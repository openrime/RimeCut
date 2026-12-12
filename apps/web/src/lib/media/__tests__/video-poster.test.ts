import { expect, mock, spyOn, test } from "bun:test";
import type { MediaAsset } from "../types";
import {
	MediaAssetBackgroundTaskController,
	registerMediaAssetBackgroundTask,
} from "../background-processing";
import {
	processMediaAssets,
	restoreMediaAssetBackgroundTasks,
} from "../processing";
import { registerVideoPosterBackgroundTask } from "../video-poster";
import { storageService } from "@/services/storage/service";
import * as thumbnailWorker from "@/services/thumbnail-cache/worker-client";
import type { ThumbnailWorkerEvent } from "@/services/thumbnail-cache/worker-protocol";
import { toast } from "sonner";

function videoAsset(id: string): MediaAsset {
	return {
		id,
		name: `${id}.mp4`,
		type: "video",
		size: 1,
		lastModified: 0,
		source: { kind: "file", file: new File([id], `${id}.mp4`) },
	};
}

test("restored video assets register a poster retry when the stored thumbnail is missing", async () => {
	const asset = videoAsset("restored");
	const close = mock(() => {});
	const frameReady = Promise.withResolvers<void>();
	const stream = spyOn(
		thumbnailWorker,
		"streamAssetThumbnails",
	).mockImplementation(
		async function* (): AsyncGenerator<ThumbnailWorkerEvent> {
			await frameReady.promise;
			yield {
				type: "frame",
				frameIndex: 0,
				bitmap: { width: 160, height: 96, close },
			};
		},
	);
	const restored = await restoreMediaAssetBackgroundTasks(asset);
	const controller = new MediaAssetBackgroundTaskController();
	try {
		const done = controller.start({
			sourceAsset: restored,
			targetAssetId: "restored-target",
			applyPatch: async () => {},
		});
		expect(done).not.toBeNull();
		expect(stream).toHaveBeenCalledWith(
			expect.objectContaining({
				asset: expect.objectContaining({ id: "restored-target" }),
				targetFrameCount: 1,
				frameHeight: 96,
			}),
		);
		controller.cancel({ targetAssetId: "restored-target" });
		frameReady.resolve();
		await done;
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		controller.cancelAll();
		frameReady.resolve();
		stream.mockRestore();
	}
});

test("real video metadata imports before the poster starts, and cancellation closes a late bitmap", async () => {
	const frameReady = Promise.withResolvers<void>();
	const close = mock(() => {});
	const bitmap: ImageBitmap = { width: 160, height: 96, close };
	let returned = false;
	const stream = spyOn(
		thumbnailWorker,
		"streamAssetThumbnails",
	).mockImplementation(
		async function* (): AsyncGenerator<ThumbnailWorkerEvent> {
			try {
				await frameReady.promise;
				yield { type: "frame", frameIndex: 0, bitmap };
			} finally {
				returned = true;
			}
		},
	);
	const capacity = spyOn(storageService, "canStoreFile").mockResolvedValue({
		canStore: true,
		reason: "enough-space",
		availableBytes: 1024 ** 3,
	});
	const warning = spyOn(toast, "error").mockImplementation(() => "warning");
	const controller = new MediaAssetBackgroundTaskController();
	let asset: MediaAsset | undefined;
	try {
		const bytes = await Bun.file(
			new URL(
				"../../../../../../tests/ui_automation/fixtures/test-video.mp4",
				import.meta.url,
			),
		).arrayBuffer();
		[asset] = await processMediaAssets({
			sources: [
				{
					kind: "file",
					file: new File([bytes], "sample.mp4", { type: "video/mp4" }),
				},
			],
		});
		expect(asset).toBeDefined();
		if (!asset) throw new Error("Video was not imported");
		expect(asset.width).toBeGreaterThan(0);
		expect(asset.height).toBeGreaterThan(0);
		expect(asset.duration).toBeGreaterThan(0);
		expect(asset.thumbnailUrl).toBeUndefined();
		expect(stream).not.toHaveBeenCalled();
		const patches: unknown[] = [];
		const done = controller.start({
			sourceAsset: asset,
			targetAssetId: "registered-video",
			applyPatch: async ({ patch }) => {
				patches.push(patch);
			},
		});
		expect(done).not.toBeNull();
		expect(stream).toHaveBeenCalledWith(
			expect.objectContaining({
				asset: expect.objectContaining({ id: "registered-video" }),
				targetFrameCount: 1,
				frameHeight: 96,
			}),
		);
		controller.cancel({ targetAssetId: "registered-video" });
		frameReady.resolve();
		await done;
		expect(close).toHaveBeenCalledTimes(1);
		expect(returned).toBe(true);
		expect(patches).toEqual([]);
	} finally {
		controller.cancelAll();
		frameReady.resolve();
		if (asset?.url) URL.revokeObjectURL(asset.url);
		stream.mockRestore();
		capacity.mockRestore();
		warning.mockRestore();
	}
});

test("poster preserves prior stages, publishes only a small display image, and returns the stream after one frame", async () => {
	const source = videoAsset("merged");
	const metadataApplied = Promise.withResolvers<void>();
	const frameReady = Promise.withResolvers<void>();
	const close = mock(() => {});
	const bitmap: ImageBitmap = { width: 160, height: 96, close };
	let returned = false;
	let extraFrameRequested = false;
	const stream = spyOn(
		thumbnailWorker,
		"streamAssetThumbnails",
	).mockImplementation(
		async function* (): AsyncGenerator<ThumbnailWorkerEvent> {
			try {
				await frameReady.promise;
				yield { type: "frame", frameIndex: 0, bitmap };
				extraFrameRequested = true;
			} finally {
				expect(close).toHaveBeenCalledTimes(1);
				returned = true;
			}
		},
	);
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const draw = mock(
		(
			image: ImageBitmap,
			_x: number,
			_y: number,
			width: number,
			height: number,
		) => {
			expect(image).toBe(bitmap);
			expect([width, height]).toEqual([160, 96]);
			expect(close).not.toHaveBeenCalled();
		},
	);
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({ drawImage: draw }),
		toDataURL: () => "data:image/jpeg;base64,small",
	};
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	registerMediaAssetBackgroundTask({
		asset: source,
		task: { stages: [{ id: "metadata", run: async () => ({ width: 1920 }) }] },
	});
	registerVideoPosterBackgroundTask({ asset: source });
	const patches: unknown[] = [];
	const controller = new MediaAssetBackgroundTaskController();
	try {
		const done = controller.start({
			sourceAsset: source,
			targetAssetId: "registered",
			applyPatch: async ({ stageId, patch }) => {
				patches.push(patch);
				if (stageId === "metadata") metadataApplied.resolve();
			},
		});
		await metadataApplied.promise;
		expect(patches).toEqual([{ width: 1920 }]);
		expect(draw).not.toHaveBeenCalled();
		frameReady.resolve();
		await done;
		expect(patches).toEqual([
			{ width: 1920 },
			{ thumbnailUrl: "data:image/jpeg;base64,small" },
		]);
		expect([canvas.width, canvas.height]).toEqual([160, 96]);
		expect(draw).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);
		expect(returned).toBe(true);
		expect(extraFrameRequested).toBe(false);
	} finally {
		controller.cancelAll();
		frameReady.resolve();
		stream.mockRestore();
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
	}
});

test("poster draw failures close the bitmap and report the stage without blocking metadata", async () => {
	const source = videoAsset("failed");
	const close = mock(() => {});
	const bitmap: ImageBitmap = { width: 160, height: 96, close };
	const stream = spyOn(
		thumbnailWorker,
		"streamAssetThumbnails",
	).mockImplementation(
		async function* (): AsyncGenerator<ThumbnailWorkerEvent> {
			yield { type: "frame", frameIndex: 0, bitmap };
		},
	);
	const failure = new Error("display encoding failed");
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			createElement: () => {
				throw failure;
			},
		},
	});
	registerVideoPosterBackgroundTask({ asset: source });
	registerMediaAssetBackgroundTask({
		asset: source,
		task: { stages: [{ id: "metadata", run: async () => ({ height: 1080 }) }] },
	});
	const patches: unknown[] = [];
	const failures: unknown[] = [];
	try {
		await new MediaAssetBackgroundTaskController().start({
			sourceAsset: source,
			targetAssetId: source.id,
			applyPatch: async ({ patch }) => {
				patches.push(patch);
			},
			onStageError: (error) => {
				failures.push(error);
			},
		});
		expect(patches).toEqual([{ height: 1080 }]);
		expect(failures).toEqual([{ stageId: "poster", error: failure }]);
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		stream.mockRestore();
		if (originalDocument)
			Object.defineProperty(globalThis, "document", originalDocument);
		else Reflect.deleteProperty(globalThis, "document");
	}
});
