import { expect, test } from "bun:test";
import { observationDataAttributes } from "../tracking-observation";

test("omits non-finite tracking observation coordinates from DOM attributes", () => {
	expect(
		observationDataAttributes({
			frame: -1,
			x: Number.NaN,
			y: Number.NaN,
			status: -1,
		}),
	).toEqual({
		"data-tracking-observation-frame": -1,
		"data-tracking-observation-status": -1,
		"data-tracking-observation-x": undefined,
		"data-tracking-observation-y": undefined,
	});
});
