import { describe, expect, test } from "bun:test";
import { BlobSource } from "mediabunny";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { pickCellAspectRatio, pickSampleTime } from "../default-video-sampler";
import { pickFrameCount } from "../service";

describe("pickFrameCount", () => {
	test("clamps below MIN_FRAMES to 4", () => {
		expect(pickFrameCount({ durationSec: 1 })).toBe(4);
		expect(pickFrameCount({ durationSec: 0.1 })).toBe(4);
		expect(pickFrameCount({ durationSec: 4 })).toBe(4);
	});

	test("scales linearly in the middle band (1 frame / sec)", () => {
		expect(pickFrameCount({ durationSec: 10 })).toBe(10);
		expect(pickFrameCount({ durationSec: 60 })).toBe(60);
		expect(pickFrameCount({ durationSec: 30.5 })).toBe(31);
	});

	test("caps at MAX_FRAMES for long clips", () => {
		expect(pickFrameCount({ durationSec: 600 })).toBe(96);
		expect(pickFrameCount({ durationSec: 60 * 60 })).toBe(96);
	});

	test("degrades to MIN_FRAMES for missing / bogus durations", () => {
		expect(pickFrameCount({ durationSec: undefined })).toBe(4);
		expect(pickFrameCount({ durationSec: 0 })).toBe(4);
		expect(pickFrameCount({ durationSec: -5 })).toBe(4);
		expect(pickFrameCount({ durationSec: Number.NaN })).toBe(4);
		expect(pickFrameCount({ durationSec: Number.POSITIVE_INFINITY })).toBe(4);
	});
});

describe("pickCellAspectRatio", () => {
	test("equirectangular panorama forces 2:1", () => {
		expect(
			pickCellAspectRatio({
				panoramicProjection: "equirectangular",
				assetWidth: 1920,
				assetHeight: 1080,
			}),
		).toBe(2);
	});

	test("uses asset W:H when known", () => {
		expect(
			pickCellAspectRatio({
				panoramicProjection: undefined,
				assetWidth: 1920,
				assetHeight: 1080,
			}),
		).toBeCloseTo(1920 / 1080);
		expect(
			pickCellAspectRatio({
				panoramicProjection: undefined,
				assetWidth: 1080,
				assetHeight: 1920,
			}),
		).toBeCloseTo(1080 / 1920);
	});

	test("falls back to 16:9 when dims missing", () => {
		expect(
			pickCellAspectRatio({
				panoramicProjection: undefined,
				assetWidth: undefined,
				assetHeight: undefined,
			}),
		).toBeCloseTo(16 / 9);
		expect(
			pickCellAspectRatio({
				panoramicProjection: undefined,
				assetWidth: 0,
				assetHeight: 0,
			}),
		).toBeCloseTo(16 / 9);
	});
});

describe("pickSampleTime", () => {
	test("returns 0 for degenerate counts / durations", () => {
		expect(pickSampleTime({ index: 0, count: 1, durationSec: 10 })).toBe(0);
		expect(pickSampleTime({ index: 3, count: 4, durationSec: 0 })).toBe(0);
	});

	test("hits mid-point of each cell's source slice", () => {
		// 4 cells over 8 s → slice width 2 s → midpoints 1, 3, 5, 7.
		expect(pickSampleTime({ index: 0, count: 4, durationSec: 8 })).toBe(1);
		expect(pickSampleTime({ index: 1, count: 4, durationSec: 8 })).toBe(3);
		expect(pickSampleTime({ index: 2, count: 4, durationSec: 8 })).toBe(5);
		expect(pickSampleTime({ index: 3, count: 4, durationSec: 8 })).toBe(7);
	});

	test("caps the last cell inside the 50 ms guard band", () => {
		const last = pickSampleTime({ index: 9, count: 10, durationSec: 0.4 });
		expect(last).toBeCloseTo(0.35, 3);
	});

	test("monotonically non-decreasing across cells", () => {
		const durations = [1, 10, 300];
		for (const durationSec of durations) {
			const count = 96;
			let prev = -1;
			for (let i = 0; i < count; i++) {
				const t = pickSampleTime({ index: i, count, durationSec });
				expect(t).toBeGreaterThanOrEqual(prev);
				prev = t;
			}
		}
	});
});

describe("mediaInputSourceAdapter", () => {
	test("uses the File body for a web file source", async () => {
		const file = new File(["video-bytes"], "clip.mp4");

		const source = mediaInputSourceAdapter.create({ kind: "file", file });

		expect(source).toBeInstanceOf(BlobSource);
		expect(await source.getSize()).toBe(file.size);
	});
});
