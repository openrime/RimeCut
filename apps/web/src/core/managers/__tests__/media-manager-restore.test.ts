import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import type { EditorCore } from "@/core";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import type { MediaAsset } from "@/lib/media/types";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { clearValidatedSources } from "@/lib/media/media-admission";
import { useMediaAdmissionStore } from "@/stores/media-admission-store";
import { storageService } from "@/services/storage/service";
import * as projectFileIO from "@/services/storage/project-file-io";
import { MediaManager } from "../media-manager";

describe("MediaManager persisted project restore and admission", () => {
	beforeEach(() => {
		injectionDispatcher.clear();
		clearValidatedSources();
		useMediaAdmissionStore.getState().close();
	});

	afterEach(() => {
		injectionDispatcher.clear();
		clearValidatedSources();
		useMediaAdmissionStore.getState().close();
	});

	test("restores admitted assets normalized, surfaces rejections, and preserves stored data", async () => {
		const deleteSpy = spyOn(
			storageService,
			"deleteMediaAsset",
		).mockResolvedValue();

		const validAsset: MediaAsset = {
			id: "asset-valid",
			name: "clip.mp4",
			type: "video",
			size: 1024,
			lastModified: 1000,
			source: { kind: "native-path", path: "/media/clip.mp4" },
		};

		const rejectedAsset: MediaAsset = {
			id: "asset-rejected",
			name: "old.legacy",
			type: "video",
			size: 2048,
			lastModified: 2000,
			source: { kind: "native-path", path: "/media/old.legacy" },
		};

		spyOn(storageService, "loadAllMediaAssets").mockResolvedValue([
			validAsset,
			rejectedAsset,
		]);

		// Register admission hook
		injectionDispatcher.register({
			featureId: "format-plugin",
			point: "media.sourceAdmission",
			handle: async (ctx) => {
				if (ctx.fileName?.endsWith(".legacy")) {
					return {
						claimed: true,
						admitted: false,
						rejection: {
							status: "transfer-required",
							cause: "Legacy file rejected",
						},
					};
				}
				return { claimed: true, admitted: true };
			},
		});

		// Register normalize hook
		injectionDispatcher.register({
			featureId: "metadata-plugin",
			point: "media.normalizeAsset",
			handle: () => {
				return {
					normalizedByTest: true,
				};
			},
		});

		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "proj-1" } }) },
		} as unknown as EditorCore);
		await manager.loadProjectMedia({ projectId: "proj-1" });

		// 1. Only admitted assets are in the manager
		const assets = manager.getAssets();
		expect(assets).toHaveLength(1);
		expect(assets[0]?.id).toBe("asset-valid");
		expect((assets[0] as Record<string, unknown>).normalizedByTest).toBe(true);

		// 2. Rejection was surfaced to the store
		const storeState = useMediaAdmissionStore.getState();
		expect(storeState.isOpen).toBe(true);
		expect(storeState.rejections).toHaveLength(1);
		expect(storeState.rejections[0]?.cause).toBe("Legacy file rejected");
		expect(storeState.rejections[0]?.status).toBe("transfer-required");

		// 3. Stored project data was NOT deleted
		expect(deleteSpy).not.toHaveBeenCalled();
	});

	test("handles storage load error gracefully without unhandled rejection", async () => {
		const originalError = console.error;
		console.error = () => {};

		spyOn(storageService, "loadAllMediaAssets").mockRejectedValue(
			new Error("Database disk full"),
		);

		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "proj-fail" } }) },
		} as unknown as EditorCore);
		await manager.loadProjectMedia({ projectId: "proj-fail" });

		expect(manager.getAssets()).toHaveLength(0);
		console.error = originalError;
	});

	test("classifies missing external files as offline media without admission rejections or storage deletion", async () => {
		const deleteSpy = spyOn(
			storageService,
			"deleteMediaAsset",
		).mockResolvedValue();
		const originalIsAvailable = Object.getOwnPropertyDescriptor(
			mediaInputSourceAdapter,
			"isSourceAvailable",
		);
		const isSourceAvailable = mock(async (source: MediaAsset["source"]) => {
			if (
				(source.kind === "native-path" ||
					source.kind === "app-container-path") &&
				source.path.includes("missing")
			) {
				return false;
			}
			return true;
		});
		Object.defineProperty(mediaInputSourceAdapter, "isSourceAvailable", {
			configurable: true,
			value: isSourceAvailable,
		});

		const onlineAsset: MediaAsset = {
			id: "asset-online",
			name: "online.mp4",
			type: "video",
			size: 1024,
			lastModified: 1000,
			source: { kind: "app-container-path", path: "D:/media/online.mp4" },
		};
		const missingRimvAsset: MediaAsset = {
			id: "asset-missing-rimv",
			name: "missing.rimv",
			type: "video",
			size: 4096,
			lastModified: 2000,
			source: { kind: "app-container-path", path: "D:/media/missing.rimv" },
		};

		const loadAllSpy = spyOn(
			storageService,
			"loadAllMediaAssets",
		).mockResolvedValue([onlineAsset, missingRimvAsset]);

		const admissionCalls: string[] = [];
		injectionDispatcher.register({
			featureId: "rimv-plugin",
			point: "media.sourceAdmission",
			handle: async (ctx) => {
				admissionCalls.push(ctx.fileName ?? "");
				if (ctx.fileName?.endsWith(".rimv")) {
					return {
						claimed: true,
						admitted: false,
						rejection: {
							status: "invalid",
							cause: "Cannot read media source size: os error 2",
						},
					};
				}
				return { claimed: false, admitted: true };
			},
		});

		const originalWarn = console.warn;
		console.warn = () => {};
		try {
			const manager = new MediaManager({
				project: {
					getActiveOrNull: () => ({ metadata: { id: "proj-offline" } }),
				},
			} as unknown as EditorCore);
			await manager.loadProjectMedia({ projectId: "proj-offline" });

			expect(manager.getAssets().map((asset) => asset.id)).toEqual([
				"asset-online",
			]);
			expect(manager.getOfflineAssets().map((asset) => asset.id)).toEqual([
				"asset-missing-rimv",
			]);
			expect(admissionCalls).toEqual(["online.mp4"]);
			expect(useMediaAdmissionStore.getState().isOpen).toBe(false);
			expect(deleteSpy).not.toHaveBeenCalled();
		} finally {
			console.warn = originalWarn;
			loadAllSpy.mockRestore();
			deleteSpy.mockRestore();
			if (originalIsAvailable) {
				Object.defineProperty(
					mediaInputSourceAdapter,
					"isSourceAvailable",
					originalIsAvailable,
				);
			} else {
				delete mediaInputSourceAdapter.isSourceAvailable;
			}
		}
	});

	test("batch-authorizes persisted local media paths on project restore and skips recording/content URIs", async () => {
		const localAsset: MediaAsset = {
			id: "asset-local",
			name: "legacy.mp4",
			type: "video",
			size: 1024,
			lastModified: 1000,
			source: { kind: "app-container-path", path: "D:/legacy/clip.mp4" },
		};
		const recordingAsset: MediaAsset = {
			id: "asset-rec",
			name: "rec.webm",
			type: "video",
			size: 512,
			lastModified: 2000,
			source: {
				kind: "app-container-path",
				path: "recording://session-1/clip",
			},
		};
		const loadAllSpy = spyOn(
			storageService,
			"loadAllMediaAssets",
		).mockResolvedValue([localAsset, recordingAsset]);
		const authorizeSpy = spyOn(
			projectFileIO,
			"authorizeProjectMediaLocator",
		).mockResolvedValue(true);
		const originalPrepare = Object.getOwnPropertyDescriptor(
			mediaInputSourceAdapter,
			"prepareWorkerSource",
		);
		const prepareSpy = mock(async (path: string) => path);
		Object.defineProperty(mediaInputSourceAdapter, "prepareWorkerSource", {
			configurable: true,
			value: prepareSpy,
		});
		try {
			const manager = new MediaManager({
				project: {
					getActiveOrNull: () => ({ metadata: { id: "proj-legacy" } }),
				},
			} as unknown as EditorCore);
			await manager.loadProjectMedia({ projectId: "proj-legacy" });

			expect(authorizeSpy).toHaveBeenCalledTimes(1);
			expect(authorizeSpy).toHaveBeenCalledWith(["D:/legacy/clip.mp4"]);
			expect(prepareSpy).toHaveBeenCalledWith("D:/legacy/clip.mp4");
			expect(manager.getAssets().map((asset) => asset.id)).toEqual([
				"asset-local",
				"asset-rec",
			]);
		} finally {
			loadAllSpy.mockRestore();
			authorizeSpy.mockRestore();
			if (originalPrepare) {
				Object.defineProperty(
					mediaInputSourceAdapter,
					"prepareWorkerSource",
					originalPrepare,
				);
			} else {
				delete mediaInputSourceAdapter.prepareWorkerSource;
			}
		}
	});
});
