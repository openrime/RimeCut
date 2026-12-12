import { expect, test } from "bun:test";
import { getPropertySourceTime } from "./property-source-time";
import type { VideoElement } from "@/lib/timeline";
import { mediaTime } from "@/lib/wasm";

const ticks = (n: number) => mediaTime({ ticks: n });
const element: VideoElement = {
	id: "video",
	type: "video",
	name: "Video",
	mediaId: "asset",
	params: {},
	startTime: ticks(120_000),
	duration: ticks(120_000),
	trimStart: ticks(60_000),
	trimEnd: ticks(0),
	retime: { rate: 2 },
};

test("retimed telemetry uses the source clock with trim and timeline offset", () => {
	expect(getPropertySourceTime(element, 150_000)).toBe(120_000);
	expect(getPropertySourceTime(element, 0)).toBe(60_000);
	expect(getPropertySourceTime(element, 999_999)).toBe(300_000);
	expect(
		getPropertySourceTime({ ...element, retime: { rate: 0.5 } }, 150_000),
	).toBe(75_000);
});

test("speed curves integrate from the trimmed source in-point rather than clip progress", () => {
	const curved: VideoElement = {
		...element,
		trimStart: ticks(0),
		retime: {
			mode: "curve",
			points: [
				{
					id: "a",
					sourceTime: ticks(0),
					rate: 1,
					tangentMode: "auto",
					segmentToNext: "step",
				},
				{
					id: "b",
					sourceTime: ticks(60_000),
					rate: 2,
					tangentMode: "auto",
					segmentToNext: "step",
				},
			],
		},
	};
	expect(getPropertySourceTime(curved, 210_000)).toBeCloseTo(120_000, 0);
	expect(
		getPropertySourceTime({ ...curved, trimStart: ticks(60_000) }, 150_000),
	).toBeCloseTo(120_000, 0);
});
