import { describe, expect, test } from "bun:test";
import { VideoCache } from "../service";
import type { PairedFrameOutput } from "../paired-producer";

class MockVideoFrame {
	closed = false;
	readonly displayWidth = 1920;
	readonly displayHeight = 1080;
	constructor(readonly timestamp: number) {}
	close(): void {
		this.closed = true;
	}
}

describe("Dual-frame acquisition & pairing for overlapping clips (same media)", () => {
	test("getDualFrameAtSync returns time-matched rear frame rather than shared latest mutable frame", () => {
		const cache = new VideoCache();
		const mediaId = "pano-media-1";

		const frame0_t5 = new MockVideoFrame(5_000_000);
		const frame1_t5 = new MockVideoFrame(4_960_000);
		const pair5: PairedFrameOutput = {
			frame0: frame0_t5 as unknown as VideoFrame,
			frame1: frame1_t5 as unknown as VideoFrame,
			timestamp: 5.0,
			duration: 1 / 30,
			sampleIndex: 150,
		};

		const frame0_t10 = new MockVideoFrame(10_000_000);
		const frame1_t10 = new MockVideoFrame(9_960_000);
		const pair10: PairedFrameOutput = {
			frame0: frame0_t10 as unknown as VideoFrame,
			frame1: frame1_t10 as unknown as VideoFrame,
			timestamp: 10.0,
			duration: 1 / 30,
			sampleIndex: 300,
		};

		// Mock pipeline with time-aware getRearPairAtTime (backed by heldPairs ring)
		const mockProducer = {
			currentRear: frame1_t10 as unknown as VideoFrame, // latest mutable state is t=10
			peekCurrent: () => pair10,
			getRearPairAtTime: (timeSecs: number): PairedFrameOutput | null => {
				if (Math.abs(timeSecs - 5.0) < 0.1) return pair5;
				if (Math.abs(timeSecs - 10.0) < 0.1) return pair10;
				return pair10;
			},
		};

		type CacheWithPipelines = {
			pipelines: Map<string, unknown>;
		};
		const cacheInternal = cache as unknown as CacheWithPipelines;
		cacheInternal.pipelines.set(mediaId, {
			isDualTrack: true,
			producer: mockProducer,
		});

		// Clip 1 (at t=5.0) must get the rear frame for t=5.0, NOT the latest (t=10.0)
		const rearClip1 = cache.getDualFrameAtSync({ mediaId, time: 5.0 });
		expect(rearClip1).not.toBeNull();
		expect(rearClip1?.timestamp).toBe(4.96);
		expect(rearClip1?.source).toBe(frame1_t5 as unknown as VideoFrame);

		// Clip 2 (at t=10.0) gets the rear frame for t=10.0
		const rearClip2 = cache.getDualFrameAtSync({ mediaId, time: 10.0 });
		expect(rearClip2).not.toBeNull();
		expect(rearClip2?.timestamp).toBe(9.96);
		expect(rearClip2?.source).toBe(frame1_t10 as unknown as VideoFrame);
		expect(cache.getCurrentFrame(mediaId)?.pairedRear?.timestamp).toBe(9.96);

		// Both frames remain open and valid for compositor rendering
		expect(frame1_t5.closed).toBe(false);
		expect(frame1_t10.closed).toBe(false);
	});
});
