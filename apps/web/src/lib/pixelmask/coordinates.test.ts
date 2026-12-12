import { describe, expect, test } from "bun:test";
import { mapPreviewMaskToElement } from "./coordinates";

const source = {
	width: 4,
	height: 2,
	data: new Uint8Array([0, 10, 20, 30, 40, 50, 60, 70]),
};

describe("preview pixelmask reprojection", () => {
	test("samples a translated element from the matching preview region", () => {
		const result = mapPreviewMaskToElement(
			source,
			{ cx: 3, cy: 1, width: 2, height: 2, rotation: 0 },
			{ width: 4, height: 2 },
		);
		expect(Array.from(result.data)).toEqual([20, 30, 60, 70]);
	});
	test("rotates around the element center rather than stretching the whole preview", () => {
		const result = mapPreviewMaskToElement(
			source,
			{ cx: 2, cy: 1, width: 2, height: 2, rotation: 180 },
			{ width: 4, height: 2 },
		);
		expect(Array.from(result.data)).toEqual([60, 50, 20, 10]);
	});
	test("preserves horizontal flip and clips pixels outside the preview", () => {
		const flipped = mapPreviewMaskToElement(
			source,
			{ cx: 2, cy: 1, width: -4, height: 2, rotation: 0 },
			{ width: 4, height: 2 },
		);
		expect(Array.from(flipped.data)).toEqual([30, 20, 10, 0, 70, 60, 50, 40]);
		const clipped = mapPreviewMaskToElement(
			source,
			{ cx: 0, cy: 1, width: 2, height: 2, rotation: 0 },
			{ width: 4, height: 2 },
		);
		expect(Array.from(clipped.data)).toEqual([0, 0, 0, 40]);
	});
	test("rejects an incomplete mask and non-finite geometry", () => {
		expect(() =>
			mapPreviewMaskToElement(
				{ ...source, data: new Uint8Array(1) },
				{ cx: 2, cy: 1, width: 2, height: 2, rotation: 0 },
				{ width: 4, height: 2 },
			),
		).toThrow("Invalid pixel mask");
		expect(() =>
			mapPreviewMaskToElement(
				source,
				{ cx: NaN, cy: 1, width: 2, height: 2, rotation: 0 },
				{ width: 4, height: 2 },
			),
		).toThrow("no visible area");
	});
});
