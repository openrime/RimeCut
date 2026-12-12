import { describe, expect, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import type {
	DualLensCalibration,
	PerLensCalibration,
} from "@rimecut/media-telemetry";
import type { OnlinePanoramaCalibration } from "@rimecut/panorama-contract";
import { storageService } from "@/services/storage/service";
import { MediaManager } from "../media-manager";
import type { HeadlessProjectAdapter } from "../headless-project-adapter";

const lens: PerLensCalibration = {
	fx: 1000,
	fy: 1000,
	cx: 500,
	cy: 500,
	xi: 0,
	radialDistortion: [0, 0, 0],
	tangentialDistortion: [0, 0],
	calibWidth: 1000,
	calibHeight: 1000,
};

const calibration: DualLensCalibration = {
	projectionModel: "mei",
	primary: lens,
	secondary: lens,
	secondaryToPrimaryQ: [1, 0, 0, 0],
};

const online: OnlinePanoramaCalibration = {
	version: 1,
	calibration,
	sourceTime: 240_000,
	algorithmId: "test/v1",
	updatedAt: 10,
};

function mediaAsset(id = "media"): MediaAsset {
	return {
		id,
		name: `${id}.mp4`,
		type: "video",
		size: 6,
		lastModified: 0,
		source: { kind: "file", file: new File(["source"], `${id}.mp4`) },
		url: "blob:source",
	};
}

interface Fixture {
	manager: MediaManager;
	updates: Readonly<Record<string, unknown>>[];
	invalidateCalls: () => number;
	setProjectId(id: string): void;
}

function createFixture(
	initial = mediaAsset(),
	updateMediaMetadata?: (
		id: string,
		metadata: Readonly<Record<string, unknown>>,
	) => Promise<void>,
): Fixture {
	let projectId = "project";
	let invalidations = 0;
	const updates: Readonly<Record<string, unknown>>[] = [];
	const manager = new MediaManager({
		project: {
			getActiveOrNull: () => ({ metadata: { id: projectId } }),
		},
		renderer: {
			invalidate: () => {
				invalidations += 1;
			},
		},
	} as unknown as EditorCore);
	manager.attachHeadlessSession({
		registerMediaResources: () => () => {},
		updateMediaMetadata:
			updateMediaMetadata ??
			(async (_id: string, metadata: Readonly<Record<string, unknown>>) => {
				updates.push(metadata);
			}),
	} as unknown as HeadlessProjectAdapter);
	manager.setAssets({ assets: [initial] });
	return {
		manager,
		updates,
		invalidateCalls: () => invalidations,
		setProjectId(id) {
			projectId = id;
		},
	};
}

describe("MediaManager online calibration metadata", () => {
	test("persists and publishes the project result to storage, the Session and the asset list", async () => {
		const fixture = createFixture();
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		try {
			const result = await fixture.manager.updateMediaAssetMetadata({
				projectId: "project",
				mediaId: "media",
				patch: { onlinePanoramaCalibration: online },
			});
			expect(result.onlinePanoramaCalibration).toEqual(online);
			expect(fixture.manager.getAssets()[0].onlinePanoramaCalibration).toEqual(
				online,
			);
			expect(save).toHaveBeenCalledTimes(1);
			expect(
				save.mock.calls[0]?.[0].mediaAsset.onlinePanoramaCalibration,
			).toEqual(online);
			expect(fixture.updates.at(-1)?.onlinePanoramaCalibration).toEqual(online);
			expect(fixture.invalidateCalls()).toBe(1);
		} finally {
			save.mockRestore();
		}
	});

	test("a Session failure restores both persisted and live metadata", async () => {
		const fixture = createFixture(mediaAsset(), async (_id, metadata) => {
			fixture.updates.push(metadata);
			if (metadata.onlinePanoramaCalibration != null)
				throw new Error("worker failed");
		});
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		try {
			await expect(
				fixture.manager.updateMediaAssetMetadata({
					projectId: "project",
					mediaId: "media",
					patch: { onlinePanoramaCalibration: online },
				}),
			).rejects.toThrow("worker failed");
			expect(
				fixture.manager.getAssets()[0].onlinePanoramaCalibration,
			).toBeUndefined();
			expect(save).toHaveBeenCalledTimes(2);
			expect(
				save.mock.calls[1]?.[0].mediaAsset.onlinePanoramaCalibration,
			).toBeUndefined();
			expect(fixture.updates.at(-1)?.onlinePanoramaCalibration).toBeNull();
			expect(fixture.invalidateCalls()).toBe(0);
		} finally {
			save.mockRestore();
		}
	});

	test("a project switch during Session propagation rolls the commit back", async () => {
		const workerStarted = Promise.withResolvers<void>();
		const workerGate = Promise.withResolvers<void>();
		const fixture = createFixture(mediaAsset(), async (_id, metadata) => {
			fixture.updates.push(metadata);
			// The attach-time metadata synchronization is not the commit under test.
			if (metadata.onlinePanoramaCalibration === undefined) return;
			workerStarted.resolve();
			await workerGate.promise;
		});
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		try {
			const done = fixture.manager.updateMediaAssetMetadata({
				projectId: "project",
				mediaId: "media",
				patch: { onlinePanoramaCalibration: online },
			});
			await workerStarted.promise;
			fixture.setProjectId("other-project");
			workerGate.resolve();
			const result = await done;
			expect(result.onlinePanoramaCalibration).toBeUndefined();
			expect(
				fixture.manager.getAssets()[0].onlinePanoramaCalibration,
			).toBeUndefined();
			expect(save).toHaveBeenCalledTimes(2);
			expect(save.mock.calls[1]?.[0].projectId).toBe("project");
			expect(
				save.mock.calls[1]?.[0].mediaAsset.onlinePanoramaCalibration,
			).toBeUndefined();
		} finally {
			save.mockRestore();
		}
	});

	test("a storage failure publishes nothing", async () => {
		const fixture = createFixture();
		const save = spyOn(storageService, "saveMediaAsset").mockRejectedValue(
			new Error("storage failed"),
		);
		try {
			await expect(
				fixture.manager.updateMediaAssetMetadata({
					projectId: "project",
					mediaId: "media",
					patch: { onlinePanoramaCalibration: online },
				}),
			).rejects.toThrow("storage failed");
			expect(
				fixture.manager.getAssets()[0].onlinePanoramaCalibration,
			).toBeUndefined();
			expect(
				fixture.updates.some(
					(metadata) => metadata.onlinePanoramaCalibration !== undefined,
				),
			).toBe(false);
			expect(fixture.invalidateCalls()).toBe(0);
		} finally {
			save.mockRestore();
		}
	});

	test("reset forwards an explicit null Session key so native IPC cannot retain the override", async () => {
		const calibrated = {
			...mediaAsset(),
			onlinePanoramaCalibration: online,
		};
		const fixture = createFixture(calibrated);
		const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
		try {
			await fixture.manager.updateMediaAssetMetadata({
				projectId: "project",
				mediaId: "media",
				patch: { onlinePanoramaCalibration: undefined },
			});
			expect(
				fixture.manager.getAssets()[0].onlinePanoramaCalibration,
			).toBeUndefined();
			const sessionUpdate = fixture.updates.at(-1);
			expect(
				sessionUpdate &&
					Object.hasOwn(sessionUpdate, "onlinePanoramaCalibration"),
			).toBe(true);
			expect(sessionUpdate?.onlinePanoramaCalibration).toBeNull();
			expect(
				save.mock.calls[0]?.[0].mediaAsset.onlinePanoramaCalibration,
			).toBeUndefined();
		} finally {
			save.mockRestore();
		}
	});
});
