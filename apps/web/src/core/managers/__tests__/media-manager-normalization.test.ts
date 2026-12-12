import { expect, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import { registerMediaAssetBackgroundTask } from "@/lib/media/background-processing";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { storageService } from "@/services/storage/service";
import { MediaManager } from "../media-manager";

test("late telemetry is normalized before publication and persistence", async () => {
	const featureId = "test-video-relative-imu";
	injectionDispatcher.register({
		featureId,
		point: "media.normalizeAsset",
		handle: ({ asset }) => {
			const gyro = asset.gyro as Record<string, unknown> | undefined;
			return gyro
				? { gyro: { ...gyro, imuTimestampsVideoRelative: true } }
				: {};
		},
	});
	const manager = new MediaManager({
		project: { getActiveOrNull: () => ({ metadata: { id: "project" } }) },
	} as unknown as EditorCore);
	const original: MediaAsset = {
		id: "late-telemetry",
		name: "source.mp4",
		type: "video",
		size: 6,
		lastModified: 0,
		source: { kind: "file", file: new File(["source"], "source.mp4") },
		url: "blob:source",
	};
	manager.setAssets({ assets: [original] });
	const stagedSource = { ...original, id: "telemetry-source" };
	registerMediaAssetBackgroundTask({
		asset: stagedSource,
		task: {
			stages: [
				{
					id: "telemetry",
					run: async () => ({
						gyro: {
							hasImu: true,
							hasQuaternions: false,
							sampleRate: 1_000,
							sampleCount: 2,
							imuDataRef: original.id,
							defaultSyncOffsetMs: 7,
						},
					}),
				},
			],
		},
	});
	const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
	try {
		await manager.startMediaAssetBackgroundTask({
			projectId: "project",
			sourceAsset: stagedSource,
			targetAssetId: original.id,
		});
		const patched = manager.getAssets()[0];
		expect(patched?.gyro?.imuTimestampsVideoRelative).toBe(true);
		expect(patched?.gyro?.defaultSyncOffsetMs).toBe(7);
		expect(
			save.mock.calls[0]?.[0].mediaAsset.gyro?.imuTimestampsVideoRelative,
		).toBe(true);
		expect(patched?.source).toBe(original.source);
	} finally {
		save.mockRestore();
		injectionDispatcher.unregisterFeature(featureId);
	}
});
