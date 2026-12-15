import { describe, expect, it } from "bun:test";
import type { Mask } from "../types";
import { appendMask } from "../append-mask";

const mask = (id: string): Mask => ({
	id,
	type: "rectangle",
	params: {
		centerX: 0,
		centerY: 0,
		width: 0.5,
		height: 0.5,
		rotation: 0,
		scale: 1,
		feather: 0,
		inverted: false,
		strokeColor: "#ffffff",
		strokeWidth: 0,
		strokeAlign: "center",
	},
});

describe("appendMask", () => {
	it("keeps existing mask identities and appends the new mask", () => {
		const first = mask("first");
		const second = mask("second");
		const result = appendMask([first], second);

		expect(result).toEqual([first, second]);
		expect(result[0]).toBe(first);
		expect(result).not.toBe([first]);
	});

	it("starts a new group when the element has no masks", () => {
		const next = mask("first");
		expect(appendMask(undefined, next)).toEqual([next]);
	});
});
