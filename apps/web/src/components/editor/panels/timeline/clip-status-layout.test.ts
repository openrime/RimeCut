import { expect, test } from "bun:test";
import { layoutClipStatus, preparationTicks } from "./clip-status-layout";
test("preflight counts pending, fallback and failed intervals once after trimming and retiming", () => {
	const gap = preparationTicks(
		[
			[
				{ start: 5, end: 14, state: "ready" },
				{ start: 10, end: 16, state: "ready" },
				{ start: 16, end: 19, state: "failed" },
				{ start: 22, end: 25, state: "unsupported" },
				{ start: 26, end: 50, state: "ready" },
			],
		],
		10,
		(t) => (t - 10) / 2,
	);
	expect(gap).toEqual({ failed: 2, unsupported: 2, pending: 1 });
	expect(preparationTicks([[]], 20, (x) => x).pending).toBe(20);
	expect(preparationTicks([], 20, (x) => x).pending).toBe(0);
	expect(
		preparationTicks([[{ start: 0, end: 30, state: "ready" }]], 20, (x) => x)
			.pending,
	).toBe(0);
});
test("merge concurrent job gaps and keep a failed span visible", () => {
	const result = preparationTicks(
		[
			[
				{ start: 0, end: 8, state: "ready" },
				{ start: 0, end: 8, state: "ready" },
				{ start: 9, end: 15, state: "failed" },
			],
			[
				{ start: 0, end: 3, state: "ready" },
				{ start: 5, end: 12, state: "unsupported" },
			],
		],
		20,
		(x) => x,
	);
	expect(result).toEqual({ pending: 7, unsupported: 4, failed: 6 });
});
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
