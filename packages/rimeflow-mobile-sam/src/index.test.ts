import { describe, expect, test } from "bun:test";
import {
	decodeMobileSamMask,
	mobileSamPromptTensors,
	mobileSamRgbTensor,
} from "./index";

describe("MobileSAM CPU model contract", () => {
	test("browser-export input remains HWC RGB in pixel units", () => {
		expect(
			Array.from(
				mobileSamRgbTensor(
					new Uint8ClampedArray([12, 34, 56, 255, 78, 90, 123, 255]),
				),
			),
		).toEqual([12, 34, 56, 78, 90, 123]);
	});
	test("maps both box corners with foreground-independent corner labels", () => {
		const box = mobileSamPromptTensors(
			{ kind: "box", box: [0.25, 0.25, 0.75, 0.75] },
			1024,
			684,
		);
		expect(Array.from(box.pointCoords)).toEqual([256, 171, 768, 513]);
		expect(Array.from(box.pointLabels)).toEqual([2, 3]);
		const point = mobileSamPromptTensors(
			{ kind: "points", points: [{ x: 0.5, y: 0.5, label: 1 }] },
			1024,
			684,
		);
		expect(Array.from(point.pointCoords)).toEqual([512, 342, 0, 0]);
		expect(Array.from(point.pointLabels)).toEqual([1, -1]);
	});
	test("selects the quality-ranked candidate and restores non-square R8", () => {
		const output = decodeMobileSamMask(
			{ dims: [1, 2, 1, 2], data: new Float32Array([-1, -1, -1, 1]) },
			{ dims: [1, 2], data: new Float32Array([0.1, 0.9]) },
			4,
			2,
		);
		expect(Array.from(output)).toEqual([0, 0, 255, 255, 0, 0, 255, 255]);
	});
	test("rejects incomplete logits or NaN quality instead of producing a misleading empty mask", () => {
		expect(() =>
			decodeMobileSamMask(
				{ dims: [1, 1, 1, 2], data: new Float32Array(1) },
				{ dims: [1, 1], data: new Float32Array([1]) },
				2,
				1,
			),
		).toThrow("invalid mask");
		expect(() =>
			decodeMobileSamMask(
				{ dims: [1, 1, 1, 1], data: new Float32Array([1]) },
				{ dims: [1, 1], data: new Float32Array([NaN]) },
				1,
				1,
			),
		).toThrow("non-finite");
	});
});
