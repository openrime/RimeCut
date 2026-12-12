import { expect, test } from "bun:test";
import { buildWaveformSampleBuckets } from "../waveform-summary";
import type { CurveRetimeConfig } from "@/lib/timeline";
import { mediaTime, TICKS_PER_SECOND } from "@/lib/wasm";

test("trimmed speed ramp maps waveform buckets to absolute source samples", () => {
	const retime: CurveRetimeConfig = {
		mode: "curve",
		points: [
			{
				id: "a",
				sourceTime: mediaTime({ ticks: 0 }),
				rate: 1,
				segmentToNext: "step",
				tangentMode: "flat",
			},
			{
				id: "b",
				sourceTime: mediaTime({ ticks: 3 * TICKS_PER_SECOND }),
				rate: 2,
				segmentToNext: "step",
				tangentMode: "flat",
			},
		],
	};
	const buckets = buildWaveformSampleBuckets({
		clipLeftPx: 0,
		clipRightPx: 200,
		barCount: 1,
		pixelsPerSecond: 100,
		clipDurationSec: 2,
		sourceStartSec: 2,
		retime,
		sampleRate: 48000,
		maxSampleExclusive: 480000,
		barStepPx: 200,
	});
	expect(buckets).toEqual([{ bucketStart: 96000, bucketEnd: 240000 }]);
});
