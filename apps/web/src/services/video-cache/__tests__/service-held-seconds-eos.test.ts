import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { MediaSource } from "@rimecut/api";
import * as pipelineModule from "../init-pipeline";
import type { NativeFrameOutput } from "../native-producer";
import { NativeProducer } from "../native-producer";
import { VideoCache } from "../service";

/**
 * Decode-clock signals distinguish buffered frames from demux feed EOS.
 * Producer EOS certifies completed input and decoder output, while FIFO frames
 * may remain. These tests cover cache signal forwarding; producer tests own
 * the flush/pending-output guarantee.
 */

class StubProducer extends NativeProducer {
	tailTimestamp: number | null = null;
	feedEos = false;

	override get fifoTailTimestamp(): number | null {
		return this.tailTimestamp;
	}

	override get isFeedEos(): boolean {
		return this.feedEos;
	}

	override peekCurrent(): NativeFrameOutput {
		return {
			// Clock-only fixture; this test must not access or copy pixels.
			frame0: {
				codedWidth: 16,
				codedHeight: 16,
				codedRect: null,
				displayWidth: 16,
				displayHeight: 16,
				visibleRect: null,
				format: "RGBA",
				colorSpace: {
					primaries: null,
					transfer: null,
					matrix: null,
					fullRange: null,
					toJSON: () => ({}),
				},
				timestamp: 5_990_000,
				duration: 16_667,
				allocationSize() {
					throw new Error("clock fixture has no pixels");
				},
				async copyTo() {
					throw new Error("clock fixture has no pixels");
				},
				clone() {
					throw new Error("clock fixture has no pixels");
				},
				close() {},
			},
			frame1: null,
			timestamp: 5.99,
			duration: 1 / 60,
			sampleIndex: 359,
		};
	}
}

class StubPairedSeekProducer extends StubProducer {
	releaseBuffers(): void {}
}

function attachAsset(cache: InstanceType<typeof VideoCache>): MediaSource {
	const file = new File([], "short.mp4", { type: "video/mp4" });
	const source: MediaSource = { kind: "file", file };
	cache.attach({
		getTimelineVideos: () => [{ mediaId: "short", source }],
		subscribe: () => () => undefined,
	});
	return source;
}

describe("VideoCache decode-clock signals", () => {
	let currentProducer: StubProducer;
	let restorePipeline: () => void;
	beforeEach(() => {
		currentProducer = new StubProducer({ mediaId: "short", path: "short.mp4" });
		const stub = spyOn(pipelineModule, "initPipeline").mockResolvedValue({
			producer: currentProducer,
			frameRate: 60,
			frameCount: 360,
			isDualTrack: false,
			rotation: 0,
		});
		restorePipeline = () => stub.mockRestore();
	});
	afterEach(() => restorePipeline());

	test("held seconds reports the buffered tail while decoding", async () => {
		const cache = new VideoCache();
		const source = attachAsset(cache);
		await cache.getFrameAt({ mediaId: "short", source, time: 2 });

		currentProducer.tailTimestamp = 3.5;
		expect(cache.getHeldFrameSourceSeconds("short")).toBe(3.5);

		currentProducer.tailTimestamp = null;
		expect(cache.getHeldFrameSourceSeconds("short")).toBe(5.99);
	});

	test("held seconds keeps reporting after feed EOS (tail playback still clamps)", async () => {
		const cache = new VideoCache();
		const source = attachAsset(cache);
		await cache.getFrameAt({ mediaId: "short", source, time: 2 });

		// Feed exhausted but buffered frames remain: the clock still gates on
		// the tail so normal tail playback does not skip frames.
		currentProducer.feedEos = true;
		currentProducer.tailTimestamp = 5.5;
		expect(cache.getHeldFrameSourceSeconds("short")).toBe(5.5);
	});

	test("isPipelineEos reflects the feed EOS signal per instance", async () => {
		const cache = new VideoCache();
		const source = attachAsset(cache);
		await cache.getFrameAt({ mediaId: "short", source, time: 2 });

		expect(cache.isPipelineEos("short")).toBe(false);
		currentProducer.feedEos = true;
		expect(cache.isPipelineEos("short")).toBe(true);
	});

	test("unknown media reports no held seconds and no EOS", () => {
		const cache = new VideoCache();
		expect(cache.getHeldFrameSourceSeconds("missing")).toBeNull();
		expect(cache.isPipelineEos("missing")).toBe(false);
	});

	test("retains a dual-track exact preview seek until playback or idle expiry", async () => {
		const cache = new VideoCache();
		const source = attachAsset(cache);
		const producer = new StubPairedSeekProducer({
			mediaId: "short",
			path: "short.mp4",
		});
		spyOn(pipelineModule, "initPipeline").mockResolvedValue({
			producer,
			frameRate: 60,
			frameCount: 360,
			isDualTrack: true,
			rotation: 0,
		});
		const frame = producer.peekCurrent();
		spyOn(producer, "sampleAt").mockResolvedValue({
			...frame,
			frame1: frame.frame0,
		});
		const releaseBuffers = spyOn(producer, "releaseBuffers");
		const seek = { mediaId: "short", source, time: 2 };
		try {
			expect(await cache.getExactFrameAt(seek)).not.toBeNull();
			cache.setScrubbing(false);
			expect(releaseBuffers).not.toHaveBeenCalled();
			cache.setPlaybackActive(true);
			cache.setPlaybackActive(false);
			expect(releaseBuffers).toHaveBeenCalledTimes(1);

			expect(await cache.getExactFrameAt(seek)).not.toBeNull();
			cache.setScrubbing(false);
			expect(releaseBuffers).toHaveBeenCalledTimes(1);
			await Bun.sleep(450);
			expect(releaseBuffers).toHaveBeenCalledTimes(2);
		} finally {
			cache.clearAll();
		}
	});

	test("failed warmUp cancels its hold timer and never double-decrements a sibling pin", async () => {
		const origHold = (VideoCache as unknown as { WARMUP_PIN_HOLD_MS: number })
			.WARMUP_PIN_HOLD_MS;
		(
			VideoCache as unknown as { WARMUP_PIN_HOLD_MS: number }
		).WARMUP_PIN_HOLD_MS = 25;
		const cache = new VideoCache();
		const file = new File([], "fail-warmup.mp4", { type: "video/mp4" });
		const source: MediaSource = { kind: "file", file };
		try {
			const pinnedKeys = (
				cache as unknown as { pinnedKeys: Map<string, number> }
			).pinnedKeys;
			// Simulate a sibling caller holding an active pin on the same key.
			pinnedKeys.set("fail-warmup", 1);

			spyOn(currentProducer, "scrubSeek").mockRejectedValueOnce(
				new Error("scrub failed"),
			);
			await expect(
				cache.warmUp({ mediaId: "fail-warmup", source, time: 0 }),
			).rejects.toThrow("scrub failed");
			// Failed warmUp releases only its own pin immediately; sibling pin stays 1.
			expect(pinnedKeys.get("fail-warmup")).toBe(1);

			// After the hold window elapses, the cancelled timer must NOT decrement
			// the sibling caller's pin.
			await Bun.sleep(60);
			expect(pinnedKeys.get("fail-warmup")).toBe(1);
		} finally {
			(
				VideoCache as unknown as { WARMUP_PIN_HOLD_MS: number }
			).WARMUP_PIN_HOLD_MS = origHold;
			cache.clearAll();
		}
	});
});
