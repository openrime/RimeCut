import { expect, test } from "bun:test";
import { computeGroupResize } from "../compute-resize";
import type { GroupResizeMember } from "../types";
import { mediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";

const member: GroupResizeMember = {
	trackId: "main",
	elementId: "video",
	startTime: mediaTime({ ticks: 600000 }),
	duration: mediaTime({ ticks: 240000 }),
	trimStart: mediaTime({ ticks: 120000 }),
	trimEnd: mediaTime({ ticks: 120000 }),
	sourceDuration: mediaTime({ ticks: 600000 }),
	leftNeighborBound: null,
	rightNeighborBound: null,
	retime: {
		mode: "curve",
		points: [
			{
				id: "slow",
				sourceTime: ZERO_MEDIA_TIME,
				rate: 0.5,
				segmentToNext: "step",
				tangentMode: "auto",
			},
			{
				id: "normal",
				sourceTime: mediaTime({ ticks: 120000 }),
				rate: 1,
				segmentToNext: "step",
				tangentMode: "auto",
			},
			{
				id: "fast",
				sourceTime: mediaTime({ ticks: 240000 }),
				rate: 2,
				segmentToNext: "step",
				tangentMode: "auto",
			},
		],
	},
};

test("right resize maps its delta at the source out point instead of the source in point", () => {
	const result = computeGroupResize({
		members: [member],
		side: "right",
		deltaTime: mediaTime({ ticks: 60000 }),
		fps: { numerator: 30, denominator: 1 },
	});
	expect(result.updates[0].patch.trimEnd).toBe(ZERO_MEDIA_TIME);
	expect(result.updates[0].patch.trimStart).toBe(member.trimStart);
	expect(result.updates[0].patch.duration).toBe(mediaTime({ ticks: 300000 }));
});

test("left expansion integrates backward across the source in point", () => {
	const result = computeGroupResize({
		members: [member],
		side: "left",
		deltaTime: mediaTime({ ticks: -60000 }),
		fps: { numerator: 30, denominator: 1 },
	});
	expect(result.updates[0].patch.trimStart).toBe(mediaTime({ ticks: 90000 }));
	expect(result.updates[0].patch.trimEnd).toBe(member.trimEnd);
	expect(result.updates[0].patch.duration).toBe(mediaTime({ ticks: 300000 }));
});
