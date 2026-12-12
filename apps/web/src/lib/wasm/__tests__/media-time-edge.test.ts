import { describe, expect, test } from "bun:test";
import {
	addMediaTime,
	clampMediaTime,
	maxMediaTime,
	mediaTime,
	minMediaTime,
	roundMediaTime,
	subMediaTime,
	ZERO_MEDIA_TIME,
} from "@/lib/wasm/media-time";
import type { MediaTime } from "@/lib/wasm/media-time";

const mt = (n: number) => n as unknown as MediaTime;

describe("mediaTime", () => {
	test("accepts integer ticks", () => {
		expect(mediaTime({ ticks: 0 })).toBe(mt(0));
		expect(mediaTime({ ticks: 120000 })).toBe(mt(120000));
		expect(mediaTime({ ticks: -120000 })).toBe(mt(-120000));
	});

	test("accepts large integers", () => {
		expect(mediaTime({ ticks: Number.MAX_SAFE_INTEGER })).toBe(
			mt(Number.MAX_SAFE_INTEGER),
		);
	});

	test("throws on non-integer in dev", () => {
		expect(() => mediaTime({ ticks: 1.5 })).toThrow(
			"requires an integer tick count",
		);
		expect(() => mediaTime({ ticks: 0.1 })).toThrow();
	});

	test("throws on NaN", () => {
		expect(() => mediaTime({ ticks: NaN })).toThrow();
	});
});

describe("roundMediaTime", () => {
	test("rounds positive half away from zero", () => {
		expect(roundMediaTime({ time: 1.5 })).toBe(mt(2));
		expect(roundMediaTime({ time: 2.4 })).toBe(mt(2));
		expect(roundMediaTime({ time: 2.5 })).toBe(mt(3));
	});

	test("rounds negative half away from zero", () => {
		expect(roundMediaTime({ time: -1.5 })).toBe(mt(-2));
		expect(roundMediaTime({ time: -2.4 })).toBe(mt(-2));
		expect(roundMediaTime({ time: -2.5 })).toBe(mt(-3));
	});

	test("normalizes negative zero to zero", () => {
		expect(roundMediaTime({ time: -0.0 })).toBe(mt(0));
		expect(Object.is(roundMediaTime({ time: -0.0 }), 0)).toBe(true);
	});

	test("normalizes small negative to zero", () => {
		expect(roundMediaTime({ time: -0.4 })).toBe(mt(0));
	});

	test("handles zero", () => {
		expect(roundMediaTime({ time: 0 })).toBe(mt(0));
	});

	test("handles large values", () => {
		expect(roundMediaTime({ time: 1e15 })).toBe(mt(1e15));
		expect(roundMediaTime({ time: -1e15 })).toBe(mt(-1e15));
	});
});

describe("addMediaTime", () => {
	test("adds two values", () => {
		expect(addMediaTime({ a: mt(100), b: mt(200) })).toBe(mt(300));
	});

	test("identity with zero", () => {
		expect(addMediaTime({ a: mt(42), b: ZERO_MEDIA_TIME })).toBe(mt(42));
		expect(addMediaTime({ a: ZERO_MEDIA_TIME, b: mt(42) })).toBe(mt(42));
	});

	test("handles negatives", () => {
		expect(addMediaTime({ a: mt(100), b: mt(-50) })).toBe(mt(50));
	});
});

describe("subMediaTime", () => {
	test("subtracts two values", () => {
		expect(subMediaTime({ a: mt(300), b: mt(100) })).toBe(mt(200));
	});

	test("produces negative", () => {
		expect(subMediaTime({ a: mt(0), b: mt(100) })).toBe(mt(-100));
	});

	test("inverse of add", () => {
		const a = mt(120000);
		const b = mt(60000);
		expect(subMediaTime({ a: addMediaTime({ a, b }), b })).toBe(mt(120000));
	});
});

describe("maxMediaTime", () => {
	test("returns larger value", () => {
		expect(maxMediaTime({ a: mt(10), b: mt(20) })).toBe(mt(20));
		expect(maxMediaTime({ a: mt(20), b: mt(10) })).toBe(mt(20));
	});

	test("handles equal values", () => {
		expect(maxMediaTime({ a: mt(5), b: mt(5) })).toBe(mt(5));
	});

	test("handles negatives", () => {
		expect(maxMediaTime({ a: mt(-10), b: mt(-20) })).toBe(mt(-10));
	});
});

describe("minMediaTime", () => {
	test("returns smaller value", () => {
		expect(minMediaTime({ a: mt(10), b: mt(20) })).toBe(mt(10));
		expect(minMediaTime({ a: mt(20), b: mt(10) })).toBe(mt(10));
	});

	test("handles equal values", () => {
		expect(minMediaTime({ a: mt(5), b: mt(5) })).toBe(mt(5));
	});

	test("handles negatives", () => {
		expect(minMediaTime({ a: mt(-10), b: mt(-20) })).toBe(mt(-20));
	});
});

describe("clampMediaTime", () => {
	test("returns time when within range", () => {
		expect(
			clampMediaTime({ time: mt(50), min: mt(0), max: mt(100) }),
		).toBe(mt(50));
	});

	test("clamps to min when below", () => {
		expect(
			clampMediaTime({ time: mt(-10), min: mt(0), max: mt(100) }),
		).toBe(mt(0));
	});

	test("clamps to max when above", () => {
		expect(
			clampMediaTime({ time: mt(200), min: mt(0), max: mt(100) }),
		).toBe(mt(100));
	});

	test("returns boundary when at boundary", () => {
		expect(
			clampMediaTime({ time: mt(0), min: mt(0), max: mt(100) }),
		).toBe(mt(0));
		expect(
			clampMediaTime({ time: mt(100), min: mt(0), max: mt(100) }),
		).toBe(mt(100));
	});

	test("handles min equals max", () => {
		expect(
			clampMediaTime({ time: mt(50), min: mt(10), max: mt(10) }),
		).toBe(mt(10));
	});
});
