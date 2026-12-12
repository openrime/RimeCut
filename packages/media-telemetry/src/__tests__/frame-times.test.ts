import { expect, test } from "bun:test";
import {
	initializeVideoFrameTimes,
	encodeVideoFrameTimes,
	decodeVideoFrameTimes,
} from "../frame-times";

await initializeVideoFrameTimes();

test("frame timing serialization preserves every source PTS including duplicates and signed irregular order", () => {
	for (const times of [
		[],
		[-100, 0, 33_333, 66_867, 66_867, 50_000],
		[Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0],
		[0.125, 33_333.75, -0],
	]) {
		const encoded = JSON.parse(JSON.stringify(encodeVideoFrameTimes(times)));
		expect(Array.from(decodeVideoFrameTimes(encoded))).toEqual(times);
	}
});

test("21335 exact VFR timestamps fit twice in the existing 262144-byte response budget", () => {
	const times = Array.from({ length: 21_335 }, (_, i) => i * 33_333 + (i % 7));
	const gyro = { videoFrameTimesUs: encodeVideoFrameTimes(times) };
	const response = JSON.stringify({
		document: { gyro },
		resources: [{ gyro }],
	});
	expect(new TextEncoder().encode(response).length).toBeLessThan(200_000);
	expect(
		Array.from(
			decodeVideoFrameTimes(
				JSON.parse(response).document.gyro.videoFrameTimesUs,
			),
		),
	).toEqual(times);
});

test("corrupt timing payloads fail explicitly rather than silently dropping frame times", () => {
	expect(() =>
		decodeVideoFrameTimes({
			encoding: "delta-varint-us-v1",
			count: 1,
			data: "gA==",
		}),
	).toThrow();
	expect(() =>
		decodeVideoFrameTimes({
			encoding: "delta-varint-us-v1",
			count: 2,
			data: "AA==",
		}),
	).toThrow();
});
