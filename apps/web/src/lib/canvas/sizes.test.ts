import { describe, expect, test } from "bun:test";
import { canvasSizeForAspectRatio, DEFAULT_CANVAS_PRESETS } from "./sizes";

describe("3:4 canvas support", () => {
	test("offers 1080×1440 as a project preset and template canvas size", () => {
		const portrait = { width: 1080, height: 1440 };

		expect(DEFAULT_CANVAS_PRESETS).toContainEqual(portrait);
		expect(canvasSizeForAspectRatio("3:4")).toEqual(portrait);
	});
});
