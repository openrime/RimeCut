import { describe, expect, test } from "bun:test";
import {
	computePsnr,
	computeSsimLuma,
	psnrForRgb,
} from "../frame-quality";

// 4×4 solid grey vs itself — perfect match.
const grey4x4 = new Uint8Array(4 * 4 * 3).fill(128);

function noisyClone(source: Uint8Array, delta: number): Uint8Array {
	const clone = new Uint8Array(source.length);
	for (let index = 0; index < source.length; index++) {
		clone[index] = Math.max(
			0,
			Math.min(255, source[index] + (index % 2 === 0 ? delta : -delta)),
		);
	}
	return clone;
}

describe("computePsnr", () => {
	test("returns +Infinity when reference and candidate are byte-identical", () => {
		expect(computePsnr(grey4x4, grey4x4)).toBe(Number.POSITIVE_INFINITY);
	});

	test("returns a finite PSNR that drops as noise increases", () => {
		const low = computePsnr(grey4x4, noisyClone(grey4x4, 4));
		const high = computePsnr(grey4x4, noisyClone(grey4x4, 32));
		expect(low).toBeGreaterThan(high);
		expect(low).toBeGreaterThan(30); // small ±4 noise stays well above 30 dB
	});

	test("throws on mismatched buffer lengths", () => {
		expect(() =>
			computePsnr(grey4x4, new Uint8Array(grey4x4.length + 1)),
		).toThrow(/length mismatch/);
	});
});

describe("psnrForRgb", () => {
	test("wraps computePsnr with 3-channel byte layout", () => {
		expect(psnrForRgb(grey4x4, grey4x4, { width: 4, height: 4 })).toBe(
			Number.POSITIVE_INFINITY,
		);
	});

	test("rejects buffers whose length disagrees with the declared width/height", () => {
		expect(() =>
			psnrForRgb(grey4x4, grey4x4, { width: 4, height: 5 }),
		).toThrow(/buffer length/);
	});
});

describe("computeSsimLuma", () => {
	test("returns 1 for identical buffers", () => {
		expect(computeSsimLuma(grey4x4, grey4x4, { width: 4, height: 4 })).toBe(1);
	});

	test("returns a value in [0, 1] that drops with noise", () => {
		const clean = computeSsimLuma(grey4x4, grey4x4, { width: 4, height: 4 });
		const noisy = computeSsimLuma(
			grey4x4,
			noisyClone(grey4x4, 40),
			{ width: 4, height: 4 },
		);
		expect(clean).toBe(1);
		expect(noisy).toBeGreaterThanOrEqual(0);
		expect(noisy).toBeLessThan(clean);
	});
});
