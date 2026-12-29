import { expect, test } from "bun:test";
import { layoutClipStatus } from "./clip-status-layout";
test("clip ranges follow trim, retime and partial visibility without coloring pending gaps", () => {
	expect(
		layoutClipStatus(
			[
				{ start: 1, end: 10, state: "unsupported" },
				{ start: 10, end: 24, state: "ready" },
				{ start: 30, end: 50, state: "running" },
				{ start: 60, end: 64, state: "failed" },
			],
			10,
			(t) => (t - 20) / 2,
		),
	).toEqual([
		{ left: 0, width: 20, state: "ready" },
		{ left: 50, width: 50, state: "running" },
	]);
	expect(
		layoutClipStatus(
			[{ start: 0, end: 20, state: "ready" }],
			100,
			(t) => (t * t) / 16,
		)[0].width,
	).toBe(25);
});
