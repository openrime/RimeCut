import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import type { MediaAsset } from "@/lib/media/types";
import type { MediaSource } from "@rimecut/api";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { toast } from "sonner";
import { clearValidatedSources, executeMediaRepair } from "../media-admission";
import * as mediaProcessing from "../processing";
import {
	useMediaAdmissionStore,
	type MediaRejectionItem,
} from "@/stores/media-admission-store";

function createTestEditor(initialProjectId = "proj-main") {
	let activeProjectId: string | null = initialProjectId;
	const savedAssets: MediaAsset[] = [];

	const editor: Parameters<typeof executeMediaRepair>[0]["editor"] = {
		project: {
			getActiveOrNull: () =>
				activeProjectId ? { metadata: { id: activeProjectId } } : null,
		},
		media: {
			addMediaAsset: async ({
				projectId,
				asset,
			}: {
				projectId: string;
				asset: MediaAsset;
			}) => {
				if (projectId !== activeProjectId) {
					throw new Error(
						`Attempted insertion into inactive project ${projectId} (active is ${activeProjectId})`,
					);
				}
				savedAssets.push(asset);
				return asset;
			},
		},
	};

	return {
		editor,
		savedAssets,
		switchProject: (nextId: string | null) => {
			activeProjectId = nextId;
		},
	};
}

describe("Media repair behavioral regression", () => {
	const validSource: MediaSource = {
		kind: "native-path",
		path: "/media/repaired.mp4",
	};

	beforeEach(() => {
		injectionDispatcher.clear();
		clearValidatedSources();
		useMediaAdmissionStore.getState().clear();
	});

	afterEach(() => {
		injectionDispatcher.clear();
		mock.restore();
		clearValidatedSources();
		useMediaAdmissionStore.getState().clear();
	});

	test("suppresses duplicate concurrent repair executions and invokes provider once", async () => {
		const { editor, savedAssets } = createTestEditor();
		let runInvocations = 0;

		const mockAsset: MediaAsset = {
			id: "asset-1",
			name: "repaired.mp4",
			type: "video",
			size: 2048,
			lastModified: Date.now(),
			source: validSource,
		};
		spyOn(mediaProcessing, "processMediaAssets").mockResolvedValue([mockAsset]);

		// ponytail: deterministic async gate without wall-clock timers
		const gate = Promise.withResolvers<void>();
		const item: MediaRejectionItem = {
			id: "reject-concurrent-1",
			fileName: "legacy.mov",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => {
					runInvocations += 1;
					await gate.promise;
					return validSource;
				},
			},
		};
		useMediaAdmissionStore.getState().showRejections([item]);

		// Trigger two concurrent repair executions while provider work is pending
		const firstPromise = executeMediaRepair({ item, editor });
		const secondPromise = executeMediaRepair({ item, editor });

		// Release the gate once both have attached
		gate.resolve();
		const [firstResult, secondResult] = await Promise.all([
			firstPromise,
			secondPromise,
		]);

		expect(firstResult).toBe(true);
		expect(secondResult).toBe(true);
		expect(runInvocations).toBe(1);
		expect(savedAssets).toHaveLength(1);
		expect(useMediaAdmissionStore.getState().rejections).toHaveLength(0);
	});

	test("dismissing or closing dialog during active repair clears displayed notices while preserving in-flight execution and duplicate suppression", async () => {
		const { editor, savedAssets } = createTestEditor();
		let runInvocations = 0;

		const mockAsset: MediaAsset = {
			id: "asset-dismissed-1",
			name: "repaired.mp4",
			type: "video",
			size: 1024,
			lastModified: Date.now(),
			source: validSource,
		};
		spyOn(mediaProcessing, "processMediaAssets").mockResolvedValue([mockAsset]);

		// ponytail: deterministic gate controls resolution after dialog is closed
		const gate = Promise.withResolvers<void>();
		const itemRepairable: MediaRejectionItem = {
			id: "reject-repairable",
			fileName: "corrupt.raw",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => {
					runInvocations += 1;
					await gate.promise;
					return validSource;
				},
			},
		};

		const itemOther: MediaRejectionItem = {
			id: "reject-unrelated",
			fileName: "broken.xyz",
			status: "invalid",
			cause: "Unsupported format",
		};

		useMediaAdmissionStore
			.getState()
			.showRejections([itemRepairable, itemOther]);
		expect(useMediaAdmissionStore.getState().isOpen).toBe(true);
		expect(useMediaAdmissionStore.getState().rejections).toHaveLength(2);

		// Start repair
		const repairPromise = executeMediaRepair({
			item: itemRepairable,
			editor,
		});

		// User closes the dialog while repair is running
		useMediaAdmissionStore.getState().close();
		expect(useMediaAdmissionStore.getState().isOpen).toBe(false);
		// ponytail: close clears displayed notices; in-flight work and duplicate suppression persist
		expect(useMediaAdmissionStore.getState().rejections).toHaveLength(0);
		expect(useMediaAdmissionStore.getState().busyIds).toEqual({});

		// Triggering duplicate execution while dialog is closed must be suppressed
		const duplicateAttempt = executeMediaRepair({
			item: itemRepairable,
			editor,
		});

		// Complete in-flight provider repair
		gate.resolve();
		const [repairResult, duplicateResult] = await Promise.all([
			repairPromise,
			duplicateAttempt,
		]);

		expect(repairResult).toBe(true);
		expect(duplicateResult).toBe(true);
		expect(runInvocations).toBe(1);
		expect(savedAssets).toHaveLength(1);

		// Store remains cleared: completed repair did not resurrect old notices
		const stateAfterRepair = useMediaAdmissionStore.getState();
		expect(stateAfterRepair.rejections).toHaveLength(0);
		expect(stateAfterRepair.isOpen).toBe(false);
	});

	test("sequential import batches isolate state: batch B replaces batch A and late updates from A do not affect B", async () => {
		const { editor, savedAssets } = createTestEditor();
		let runInvocationsA = 0;

		const mockAssetA: MediaAsset = {
			id: "asset-a",
			name: "a.mp4",
			type: "video",
			size: 1024,
			lastModified: Date.now(),
			source: validSource,
		};
		spyOn(mediaProcessing, "processMediaAssets").mockResolvedValue([
			mockAssetA,
		]);

		const gateA = Promise.withResolvers<void>();
		const itemA: MediaRejectionItem = {
			id: "batch-a-item",
			fileName: "a.rimv",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => {
					runInvocationsA += 1;
					await gateA.promise;
					return {
						source: validSource,
						diagnostics: "Late diagnostic from batch A",
					};
				},
			},
		};

		const itemB: MediaRejectionItem = {
			id: "batch-b-item",
			fileName: "b.rimv",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => validSource,
			},
		};

		// 1. Show batch A and initiate repair for item A
		useMediaAdmissionStore.getState().showRejections([itemA]);
		expect(
			useMediaAdmissionStore.getState().rejections.map((r) => r.id),
		).toEqual(["batch-a-item"]);

		const repairPromiseA = executeMediaRepair({ item: itemA, editor });
		await Promise.resolve();
		expect(useMediaAdmissionStore.getState().busyIds["batch-a-item"]).toBe(
			true,
		);

		// 2. Batch B arrives: replaces batch A, clears previous item UI maps
		useMediaAdmissionStore.getState().showRejections([itemB]);
		let storeState = useMediaAdmissionStore.getState();
		expect(storeState.rejections.map((r) => r.id)).toEqual(["batch-b-item"]);
		expect(storeState.busyIds["batch-a-item"]).toBeUndefined();
		expect(storeState.busyIds["batch-b-item"]).toBeUndefined();

		// Set an active UI state on batch B to verify it is not clobbered
		useMediaAdmissionStore
			.getState()
			.setBusy({ id: "batch-b-item", busy: true });
		expect(useMediaAdmissionStore.getState().busyIds["batch-b-item"]).toBe(
			true,
		);

		// 3. Late simulated updates targeting batch A are ignored and do not affect batch B
		useMediaAdmissionStore
			.getState()
			.setBusy({ id: "batch-a-item", busy: true });
		useMediaAdmissionStore
			.getState()
			.setError({ id: "batch-a-item", error: "Stale error from A" });
		useMediaAdmissionStore
			.getState()
			.setDiagnostics({ id: "batch-a-item", diagnostics: "Stale diag from A" });
		useMediaAdmissionStore.getState().removeRejection("batch-a-item");

		storeState = useMediaAdmissionStore.getState();
		expect(storeState.rejections.map((r) => r.id)).toEqual(["batch-b-item"]);
		expect(storeState.busyIds["batch-a-item"]).toBeUndefined();
		expect(storeState.errors["batch-a-item"]).toBeUndefined();
		expect(storeState.diagnostics["batch-a-item"]).toBeUndefined();
		expect(storeState.busyIds["batch-b-item"]).toBe(true);

		// 4. Complete item A's in-flight repair (which finishes successfully, reports diagnostics, and calls removeRejection)
		gateA.resolve();
		const resultA = await repairPromiseA;

		expect(resultA).toBe(true);
		expect(runInvocationsA).toBe(1);
		expect(savedAssets).toHaveLength(1);
		expect(savedAssets[0]?.name).toBe("a.mp4");

		// Batch B remains intact and unpolluted by batch A's late success
		storeState = useMediaAdmissionStore.getState();
		expect(storeState.rejections.map((r) => r.id)).toEqual(["batch-b-item"]);
		expect(storeState.errors["batch-a-item"]).toBeUndefined();
		expect(storeState.diagnostics["batch-a-item"]).toBeUndefined();
		expect(storeState.busyIds["batch-a-item"]).toBeUndefined();
		expect(storeState.busyIds["batch-b-item"]).toBe(true);
		expect(storeState.isOpen).toBe(true);
	});

	test("re-runs admission check on repaired source and retains actionable rejection if repaired output is rejected", async () => {
		const { editor, savedAssets } = createTestEditor();

		const badOutputSource: MediaSource = {
			kind: "native-path",
			path: "/media/bad-output.invalid",
		};

		injectionDispatcher.register({
			featureId: "strict-admission-policy",
			point: "media.sourceAdmission",
			handle: async (ctx) => {
				if (ctx.fileName?.includes("bad-output")) {
					return {
						claimed: true,
						admitted: false,
						rejection: {
							status: "invalid",
							cause: "Repaired file header invalid",
						},
					};
				}
				return { claimed: true, admitted: true };
			},
		});

		const item: MediaRejectionItem = {
			id: "reject-bad-output",
			fileName: "v2-damaged.rimv",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => badOutputSource,
			},
		};
		useMediaAdmissionStore.getState().showRejections([item]);

		const result = await executeMediaRepair({ item, editor });

		expect(result).toBe(false);
		expect(savedAssets).toHaveLength(0);

		// Failed output must not silently become baseline asset; rejection is retained with error
		const storeState = useMediaAdmissionStore.getState();
		expect(storeState.rejections).toHaveLength(1);
		expect(storeState.rejections[0]?.id).toBe("reject-bad-output");
		expect(storeState.errors["reject-bad-output"]).toBe(
			"Repaired file header invalid",
		);
		expect(storeState.busyIds["reject-bad-output"]).toBe(false);
	});

	test("prevents wrong-project insertion when active project changes during asynchronous repair", async () => {
		const { editor, savedAssets, switchProject } =
			createTestEditor("proj-initial");

		const mockAsset: MediaAsset = {
			id: "asset-switched",
			name: "repaired.mp4",
			type: "video",
			size: 1024,
			lastModified: Date.now(),
			source: validSource,
		};
		spyOn(mediaProcessing, "processMediaAssets").mockResolvedValue([mockAsset]);

		const item: MediaRejectionItem = {
			id: "reject-project-switch",
			fileName: "camera.rimv",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => {
					// Simulate active project change during conversion
					switchProject("proj-different");
					return validSource;
				},
			},
		};
		useMediaAdmissionStore.getState().showRejections([item]);

		const result = await executeMediaRepair({ item, editor });

		// Must not report success and must not insert into proj-different
		expect(result).toBe(false);
		expect(savedAssets).toHaveLength(0);

		const storeState = useMediaAdmissionStore.getState();
		expect(storeState.rejections).toHaveLength(1);
		expect(storeState.errors["reject-project-switch"]).toContain(
			"Active project changed during conversion",
		);
	});

	test("surfaces provider error without losing rejection and allows actionable retry", async () => {
		const { editor, savedAssets } = createTestEditor();
		let shouldFail = true;

		const mockAsset: MediaAsset = {
			id: "asset-retry-1",
			name: "repaired.mp4",
			type: "video",
			size: 2048,
			lastModified: Date.now(),
			source: validSource,
		};
		spyOn(mediaProcessing, "processMediaAssets").mockResolvedValue([mockAsset]);

		const item: MediaRejectionItem = {
			id: "reject-retryable",
			fileName: "camera-v2.rimv",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => {
					if (shouldFail) {
						throw new Error("Transcoder failed: out of disk space");
					}
					return validSource;
				},
			},
		};
		useMediaAdmissionStore.getState().showRejections([item]);

		// First run: provider fails
		const firstResult = await executeMediaRepair({ item, editor });
		expect(firstResult).toBe(false);
		expect(savedAssets).toHaveLength(0);

		let storeState = useMediaAdmissionStore.getState();
		expect(storeState.rejections).toHaveLength(1);
		expect(storeState.errors["reject-retryable"]).toBe(
			"Transcoder failed: out of disk space",
		);
		expect(storeState.busyIds["reject-retryable"]).toBe(false);

		// Retry run: provider succeeds
		shouldFail = false;
		const retryResult = await executeMediaRepair({ item, editor });
		expect(retryResult).toBe(true);
		expect(savedAssets).toHaveLength(1);

		storeState = useMediaAdmissionStore.getState();
		expect(storeState.rejections).toHaveLength(0);
	});

	test("surfaces diagnostics and preserves other rejections upon successful repair and normal import", async () => {
		const { editor, savedAssets } = createTestEditor();
		const successToast = spyOn(toast, "success");

		const mockAsset: MediaAsset = {
			id: "asset-diag-1",
			name: "repaired.mp4",
			type: "video",
			size: 4096,
			lastModified: Date.now(),
			source: validSource,
		};
		spyOn(mediaProcessing, "processMediaAssets").mockResolvedValue([mockAsset]);

		const item1: MediaRejectionItem = {
			id: "reject-item-1",
			fileName: "v2-file1.rimv",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => ({
					source: validSource,
					diagnostics: "Version 2.3 upgraded to 3.0 (0 packet drops)",
				}),
			},
		};

		const item2: MediaRejectionItem = {
			id: "reject-item-2",
			fileName: "v2-file2.rimv",
			status: "transfer-required",
			repair: {
				labelKey: "convert_and_import",
				run: async () => validSource,
			},
		};

		useMediaAdmissionStore.getState().showRejections([item1, item2]);

		const result = await executeMediaRepair({ item: item1, editor });

		expect(result).toBe(true);
		expect(savedAssets).toHaveLength(1);

		const storeState = useMediaAdmissionStore.getState();
		// Only item1 removed; item2 retained
		expect(storeState.rejections).toHaveLength(1);
		expect(storeState.rejections[0]?.id).toBe("reject-item-2");
		expect(successToast).toHaveBeenCalledWith("Imported v2-file1.rimv", {
			description: "Version 2.3 upgraded to 3.0 (0 packet drops)",
		});
		expect(storeState.diagnostics["reject-item-1"]).toBeUndefined();
	});
});
