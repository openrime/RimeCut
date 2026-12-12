import { describe, expect, test } from "bun:test";
import { getPanoramaViewAdapter } from "../view-adapter";

describe("panorama view adapter", () => {
	test("maps projection kinds to the same gesture and rendering basis", () => {
		expect(getPanoramaViewAdapter("equidistant")).toEqual({
			panDirection: 1,
			preView: [-1, 0, 0, 0, 1, 0, 0, 0, 1],
		});
		expect(getPanoramaViewAdapter("mei")).toEqual(
			getPanoramaViewAdapter("equidistant"),
		);
		expect(getPanoramaViewAdapter("double-sphere")).toEqual({
			panDirection: -1,
			preView: [1, 0, 0, 0, 1, 0, 0, 0, 1],
		});
		expect(getPanoramaViewAdapter("equirectangular")).toEqual({
			panDirection: 1,
			preView: [1, 0, 0, 0, 1, 0, 0, 0, 1],
		});
	});

	test("returns immutable adapters so consumers cannot diverge the basis", () => {
		for (const kind of [
			"equidistant",
			"mei",
			"double-sphere",
			"equirectangular",
		] as const) {
			const adapter = getPanoramaViewAdapter(kind);
			expect(Object.isFrozen(adapter)).toBe(true);
			expect(Object.isFrozen(adapter.preView)).toBe(true);
		}
		expect(getPanoramaViewAdapter("mei")).toBe(
			getPanoramaViewAdapter("equidistant"),
		);
	});
});
