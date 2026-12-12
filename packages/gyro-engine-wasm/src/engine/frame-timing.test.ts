import { expect, test } from "bun:test";
import type { GyroMetadata } from "../types";
import { loadVideoFrameTimes } from "./frame-timing";

test("frame IIR uses the video clock independently of recorded targets", async () => {
	const metadata: GyroMetadata = {
		hasImu: true,
		hasQuaternions: false,
		hasStabilizationTargets: true,
		imuTimestampsVideoRelative: true,
		imuDataRef: "clip",
		sampleRate: 800,
		sampleCount: 80,
	};
	expect(await loadVideoFrameTimes("clip", metadata)).toBeUndefined();
	const times = [0, 33_333, 66_867, 100_200];
	expect(
		await loadVideoFrameTimes("clip", {
			...metadata,
			videoFrameTimesUs: times,
		}),
	).toEqual(Float64Array.from(times));
});

test("compact persisted source PTS reach the engine without a nominal FPS approximation", async () => {
	const { encodeVideoFrameTimes } = await import("@rimecut/media-telemetry");
	const times = [-500, 0, 33_333, 66_867, 66_867, 100_200];
	const metadata: GyroMetadata = {
		hasImu: true,
		hasQuaternions: false,
		imuDataRef: "clip",
		sampleRate: 800,
		sampleCount: 80,
		imuTimestampsVideoRelative: true,
		videoFrameTimesUs: JSON.parse(JSON.stringify(encodeVideoFrameTimes(times))),
	};
	expect(await loadVideoFrameTimes("clip", metadata)).toEqual(
		Float64Array.from(times),
	);
	expect(
		await loadVideoFrameTimes("clip", {
			...metadata,
			imuTimestampsVideoRelative: false,
		}),
	).toBeUndefined();
});
