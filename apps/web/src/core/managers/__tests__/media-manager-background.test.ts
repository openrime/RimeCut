import { describe, expect, spyOn, test } from "bun:test";
import { PUBLIC_GYRO_METHOD_CATALOG } from "@rimecut/gyro-contract";
import {
	getGyroPoseSession,
	prepareBasicStabilization,
	releaseAllGyroSessions,
	setGyroSessionProviders,
} from "@rimecut/plugin-gyro-stabilizer/runtime";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import { registerMediaAssetBackgroundTask } from "@/lib/media/background-processing";
import { storageService } from "@/services/storage/service";
import { MediaManager } from "../media-manager";
import type { HeadlessProjectAdapter } from "../headless-project-adapter";

const source = {
	kind: "file",
	file: new File(["source"], "source.mp4"),
} as const;

function mediaAsset(id: string): MediaAsset {
	return {
		id,
		name: `${id}.mp4`,
		type: "video",
		size: 6,
		lastModified: 0,
		source,
		url: "blob:source",
	};
}

describe("MediaManager staged patches", () => {
	test.each([
		"bind",
		"cancel",
		"remove",
		"dispose",
		"replace",
	])("stage readiness allows metadata before Session bind (%s)", async (action) => {
		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
		} as unknown as EditorCore);
		const original = mediaAsset("target");
		manager.setAssets({ assets: [original] });
		const metadataPersisted = Promise.withResolvers<void>();
		let posterRuns = 0;
		let cancellations = 0;
		registerMediaAssetBackgroundTask({
			asset: original,
			task: {
				cancel: () => {
					cancellations += 1;
				},
				stages: [
					{ id: "metadata", run: async () => ({ width: 1920 }) },
					{
						id: "worker-dependent-stage",
						requiresHeadlessSession: true,
						run: async () => {
							posterRuns += 1;
							return { thumbnailUrl: "data:poster" };
						},
					},
				],
			},
		});
		const unsubscribe = manager.subscribe(() => {
			if (manager.getAssets()[0]?.width === 1920) metadataPersisted.resolve();
		});
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		try {
			const done = manager.startMediaAssetBackgroundTask({
				projectId: "project",
				sourceAsset: original,
				targetAssetId: "target",
			});
			expect(done).not.toBeNull();
			await metadataPersisted.promise;
			expect(posterRuns).toBe(0);
			expect(manager.getAssets()[0]?.width).toBe(1920);
			if (action === "cancel") manager.cancelMediaAssetBackgroundTasks();
			if (action === "remove") manager.setAssets({ assets: [] });
			if (action === "dispose") manager.clearAllAssets();
			if (action === "replace") {
				const replacement = mediaAsset("replacement");
				registerMediaAssetBackgroundTask({
					asset: replacement,
					task: { stages: [{ id: "replacement", run: async () => null }] },
				});
				await manager.startMediaAssetBackgroundTask({
					projectId: "project",
					sourceAsset: replacement,
					targetAssetId: "target",
				});
			}
			manager.attachHeadlessSession({
				registerMediaResources: () => () => {},
				updateMediaMetadata: async () => {},
			} as unknown as HeadlessProjectAdapter);
			await done;
			expect(posterRuns).toBe(action === "bind" ? 1 : 0);
			expect(cancellations).toBe(action === "bind" ? 0 : 1);
			if (action === "bind")
				expect(manager.getAssets()[0]?.thumbnailUrl).toBe("data:poster");
		} finally {
			manager.cancelMediaAssetBackgroundTasks();
			unsubscribe();
			save.mockRestore();
		}
	});

	test("preserves source identity while serial background patches persist", async () => {
		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
		} as unknown as EditorCore);
		const original = mediaAsset("target");
		manager.setAssets({ assets: [original] });
		const stagedSource = mediaAsset("staged");
		registerMediaAssetBackgroundTask({
			asset: stagedSource,
			task: {
				stages: [
					{
						id: "metadata",
						run: async () =>
							({
								width: 1920,
								source: {
									kind: "file",
									file: new File(["replacement"], "replacement.mp4"),
								},
							}) as never,
					},
				],
			},
		});
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();

		await manager.startMediaAssetBackgroundTask({
			projectId: "project",
			sourceAsset: stagedSource,
			targetAssetId: "target",
		});

		const patched = manager.getAssets()[0];
		expect(patched?.source).toBe(original.source);
		expect(patched?.url).toBe(original.url);
		expect(patched?.width).toBe(1920);
		expect(save.mock.calls[0]?.[0].mediaAsset.source).toBe(original.source);
		save.mockRestore();
	});

	test("project cancellation prevents a late patch from mutating the list", async () => {
		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
		} as unknown as EditorCore);
		const original = mediaAsset("target");
		manager.setAssets({ assets: [original] });
		const stagedSource = mediaAsset("staged-late");
		const late = Promise.withResolvers<{ width: number }>();
		registerMediaAssetBackgroundTask({
			asset: stagedSource,
			task: { stages: [{ id: "metadata", run: async () => late.promise }] },
		});
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		const done = manager.startMediaAssetBackgroundTask({
			projectId: "project",
			sourceAsset: stagedSource,
			targetAssetId: "target",
		});
		manager.cancelMediaAssetBackgroundTasks();
		late.resolve({ width: 1920 });
		await done;

		expect(manager.getAssets()).toEqual([original]);
		expect(save).not.toHaveBeenCalled();
		save.mockRestore();
	});

	test("does not publish a patch whose atomic persistence fails", async () => {
		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
		} as unknown as EditorCore);
		const original = mediaAsset("target");
		manager.setAssets({ assets: [original] });
		const stagedSource = mediaAsset("staged-failure");
		registerMediaAssetBackgroundTask({
			asset: stagedSource,
			task: {
				stages: [{ id: "metadata", run: async () => ({ width: 1920 }) }],
			},
		});
		const save = spyOn(storageService, "saveMediaAsset").mockRejectedValue(
			new Error("storage failed"),
		);
		await manager.startMediaAssetBackgroundTask({
			projectId: "project",
			sourceAsset: stagedSource,
			targetAssetId: "target",
		});
		expect(manager.getAssets()).toEqual([original]);
		save.mockRestore();
	});

	test.each([
		false,
		true,
	])("publishes telemetry after an audio probe only for the same source (replaced=%s)", async (replaced) => {
		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
		} as unknown as EditorCore);
		const original = mediaAsset("target");
		manager.setAssets({ assets: [original] });
		const stagedSource = mediaAsset("staged-race");
		registerMediaAssetBackgroundTask({
			asset: stagedSource,
			task: {
				stages: [
					{
						id: "metadata",
						run: async () => ({
							telemetryStatus: "ready",
							gps: { hasGps: true },
						}),
					},
				],
			},
		});
		const saveGate = Promise.withResolvers<void>();
		const save = spyOn(storageService, "saveMediaAsset").mockImplementation(
			async () => saveGate.promise,
		);
		const done = manager.startMediaAssetBackgroundTask({
			projectId: "project",
			sourceAsset: stagedSource,
			targetAssetId: "target",
		});
		// Yield to timers so Bun's test timeout remains effective on regressions.
		const deadline = Date.now() + 1000;
		while (save.mock.calls.length === 0 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 1));
		if (save.mock.calls.length === 0) {
			manager.cancelMediaAssetBackgroundTasks();
			saveGate.resolve();
			await done;
			save.mockRestore();
			throw new Error(
				"Background metadata persistence did not start within 1s",
			);
		}
		const replacement = {
			...original,
			source: replaced
				? { kind: "file", file: new File(["other"], "other.mp4") }
				: original.source,
			audio: { channels: 2 },
		} as MediaAsset;
		manager.setAssets({ assets: [replacement] });
		saveGate.resolve();
		await done;
		const expected = replaced
			? replacement
			: { ...replacement, telemetryStatus: "ready", gps: { hasGps: true } };
		expect(manager.getAssets()).toEqual([expected]);
		expect(save.mock.calls.at(-1)?.[0].mediaAsset).toEqual(expected);
		expect(save).toHaveBeenCalled();
		save.mockRestore();
	});

	test("rejects a patch after the active project changes", async () => {
		let activeProjectId = "project";
		const manager = new MediaManager({
			project: {
				getActiveOrNull: () => ({ metadata: { id: activeProjectId } }),
			},
		} as unknown as EditorCore);
		const original = mediaAsset("target");
		manager.setAssets({ assets: [original] });
		const stagedSource = mediaAsset("staged-project-switch");
		const late = Promise.withResolvers<{ width: number }>();
		registerMediaAssetBackgroundTask({
			asset: stagedSource,
			task: { stages: [{ id: "metadata", run: async () => late.promise }] },
		});
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		const done = manager.startMediaAssetBackgroundTask({
			projectId: "project",
			sourceAsset: stagedSource,
			targetAssetId: "target",
		});
		await Promise.resolve();
		activeProjectId = "other-project";
		late.resolve({ width: 1920 });
		await done;
		expect(manager.getAssets()).toEqual([original]);
		expect(save).not.toHaveBeenCalled();
		save.mockRestore();
	});

	test.each([
		false,
		true,
	])("waits for registered worker metadata before readiness (cancel=%s)", async (cancel) => {
		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
		} as unknown as EditorCore);
		const original = {
			...mediaAsset(`worker-${cancel}`),
			telemetryStatus: "pending",
			gyro: { hasImu: false },
		};
		manager.setAssets({ assets: [original] });
		const workerStarted = Promise.withResolvers<void>();
		const workerCommit = Promise.withResolvers<void>();
		const updates: Readonly<Record<string, unknown>>[] = [];
		manager.attachHeadlessSession({
			registerMediaResources: () => () => {},
			updateMediaMetadata: async (
				_id: string,
				metadata: Readonly<Record<string, unknown>>,
			) => {
				updates.push(metadata);
				if (metadata.telemetryStatus === "ready") {
					workerStarted.resolve();
					await workerCommit.promise;
				}
			},
		} as unknown as HeadlessProjectAdapter);
		const staged = mediaAsset("worker-staged");
		registerMediaAssetBackgroundTask({
			asset: staged,
			task: {
				stages: [
					{
						id: "telemetry",
						run: async () => ({
							telemetryStatus: "ready",
							gyro: { hasImu: true },
						}),
					},
				],
			},
		});
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		try {
			const done = manager.startMediaAssetBackgroundTask({
				projectId: "project",
				sourceAsset: staged,
				targetAssetId: `worker-${cancel}`,
			});
			await workerStarted.promise;
			expect(manager.getAssets()[0]).toBe(original);
			expect(save.mock.calls[0]?.[0].mediaAsset.telemetryStatus).toBe("ready");
			if (cancel) manager.cancelMediaAssetBackgroundTasks();
			workerCommit.resolve();
			await done;
			expect(manager.getAssets()[0].telemetryStatus).toBe(
				cancel ? "pending" : "ready",
			);
			expect(updates.at(-1)?.telemetryStatus).toBe(
				cancel ? "pending" : "ready",
			);
			expect(manager.getAssets()[0].source).toBe(original.source);
		} finally {
			save.mockRestore();
		}
	});

	test("synchronizes stages completed while initial Session descriptors were opening", async () => {
		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
		} as unknown as EditorCore);
		const latest = {
			...mediaAsset("startup-ready"),
			telemetryStatus: "ready",
			gyro: { hasImu: true },
		};
		manager.setAssets({ assets: [latest] });
		const synchronized =
			Promise.withResolvers<Readonly<Record<string, unknown>>>();
		manager.attachHeadlessSession({
			registerMediaResources: () => () => {},
			updateMediaMetadata: async (
				_id: string,
				metadata: Readonly<Record<string, unknown>>,
			) => {
				synchronized.resolve(metadata);
			},
		} as unknown as HeadlessProjectAdapter);
		expect(await synchronized.promise).toMatchObject({
			telemetryStatus: "ready",
			gyro: { hasImu: true },
		});
	});

	test("releases main-thread gyro pose sessions when background telemetry updates or project assets clear", async () => {
		const released: string[] = [];
		setGyroSessionProviders({
			fusion: {
				methodCatalog: PUBLIC_GYRO_METHOD_CATALOG,
				supportedMethods: [1],
				async integrate(input) {
					return {
						id: `main-gyro:${input.assetId}`,
						assetId: input.assetId,
						payload: {},
					};
				},
				reintegrate() {},
				getCorrection: () => undefined,
				getRollingShutterCorrections: () => undefined,
				getFrameTransform: () => undefined,
				updateParams() {},
				release(session) {
					released.push(session.id);
				},
			},
			filter: {
				methodCatalog: PUBLIC_GYRO_METHOD_CATALOG,
				supportedMethods: [1],
				async smooth() {},
			},
		});
		let invalidations = 0;
		const manager = new MediaManager({
			project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
			renderer: {
				invalidate: () => {
					invalidations++;
				},
			},
		} as unknown as EditorCore);
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		try {
			const first = {
				...mediaAsset("gyro-upgrade"),
				width: 1920,
				height: 1080,
				fps: 30,
				duration: 5,
				telemetryStatus: "pending" as const,
				gyro: { hasImu: true, hasQuaternions: false },
			};
			const second = {
				...mediaAsset("gyro-clear"),
				width: 1920,
				height: 1080,
				fps: 30,
				duration: 5,
				telemetryStatus: "ready" as const,
				gyro: { hasImu: true, hasQuaternions: false },
			};
			manager.setAssets({ assets: [first, second] });
			await prepareBasicStabilization("gyro-upgrade", first, {
				"gyro.enabled": true,
			});
			await prepareBasicStabilization("gyro-clear", second, {
				"gyro.enabled": true,
			});
			expect(getGyroPoseSession("gyro-upgrade")?.id).toBe(
				"main-gyro:gyro-upgrade",
			);
			expect(getGyroPoseSession("gyro-clear")?.id).toBe("main-gyro:gyro-clear");

			const staged = mediaAsset("gyro-upgrade-stage");
			registerMediaAssetBackgroundTask({
				asset: staged,
				task: {
					stages: [
						{
							id: "telemetry",
							run: async () => ({
								telemetryStatus: "ready",
								telemetryFingerprint: "fingerprint-v2",
								gyro: { hasImu: true, sampleCount: 500 },
							}),
						},
					],
				},
			});
			await manager.startMediaAssetBackgroundTask({
				projectId: "project",
				sourceAsset: staged,
				targetAssetId: "gyro-upgrade",
			});

			expect(getGyroPoseSession("gyro-upgrade")).toBeUndefined();
			expect(released).toEqual(["main-gyro:gyro-upgrade"]);
			expect(invalidations).toBeGreaterThanOrEqual(1);

			manager.clearAllAssets();
			expect(getGyroPoseSession("gyro-clear")).toBeUndefined();
			expect(released).toEqual([
				"main-gyro:gyro-upgrade",
				"main-gyro:gyro-clear",
			]);
		} finally {
			save.mockRestore();
			releaseAllGyroSessions();
			setGyroSessionProviders(null);
		}
	});
});
