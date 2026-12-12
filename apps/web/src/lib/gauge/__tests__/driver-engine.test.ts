import { describe, expect, test } from "bun:test";
import {
	applyDriver,
	applyDrivers,
	convertUnit,
	formatGaugeDateTime,
	type DriverInputValues,
	type PartDriver,
	type PartState,
} from "../driver-engine";

const BASE: DriverInputValues = { value: 5 };

describe("applyDriver — text", () => {
	test("formats numbers with decimals", () => {
		const driver: PartDriver = {
			part: "value",
			kind: "text",
			input: "value",
			format: "number",
			dp: 1,
		};
		const state = applyDriver({ driver, values: { value: 5.25 } });
		expect(state).toMatchObject({ part: "value", text: "5.3" });
	});

	test("NaN input renders placeholder dashes", () => {
		const driver: PartDriver = {
			part: "value",
			kind: "text",
			input: "value",
			format: "number",
		};
		const state = applyDriver({ driver, values: { value: Number.NaN } });
		expect(state.text).toBe("--");
	});

	test("formats epoch milliseconds with fixed table format (no Intl)", () => {
		const driver: PartDriver = {
			part: "clock",
			kind: "text",
			input: "value",
			format: "datetime",
		};
		// 2026-10-01 08:30:05 UTC
		const epochMs = Date.UTC(2026, 9, 1, 8, 30, 5);
		const state = applyDriver({ driver, values: { value: epochMs } });
		expect(state.text).toBe("2026-10-01 08:30:05");
	});

	test("unbound input renders dashes", () => {
		const driver: PartDriver = {
			part: "value",
			kind: "text",
			input: "value",
			format: "number",
		};
		const state = applyDriver({ driver, values: {} });
		expect(state.text).toBe("--");
	});
});

describe("applyDriver — rotate", () => {
	const driver: PartDriver = {
		part: "needle",
		kind: "rotate",
		input: "value",
		domain: [0, 100],
		range: [120, 420],
	};

	test("maps domain midpoint to range midpoint", () => {
		const state = applyDriver({ driver, values: { value: 50 } });
		expect(state.rotationDeg).toBeCloseTo(270);
	});

	test("clamps out-of-domain values", () => {
		expect(
			applyDriver({ driver, values: { value: -20 } }).rotationDeg,
		).toBeCloseTo(120);
		expect(
			applyDriver({ driver, values: { value: 999 } }).rotationDeg,
		).toBeCloseTo(420);
	});

	test("NaN input holds the previous rotation", () => {
		const previous: PartState = { part: "needle", rotationDeg: 300 };
		const state = applyDriver({
			driver,
			values: { value: Number.NaN },
			previous,
		});
		expect(state.rotationDeg).toBeCloseTo(300);
	});
});

describe("applyDriver — visible", () => {
	const driver: PartDriver = {
		part: "needle",
		kind: "visible",
		when: { input: "fix", equals: 1 },
	};

	test("visible when discrete input equals the expected state", () => {
		expect(applyDriver({ driver, values: { fix: 1 } }).visible).toBe(true);
	});

	test("hidden on any other state, missing input, or NaN", () => {
		expect(applyDriver({ driver, values: { fix: 0 } }).visible).toBe(false);
		expect(applyDriver({ driver, values: {} }).visible).toBe(false);
		expect(applyDriver({ driver, values: { fix: Number.NaN } }).visible).toBe(
			false,
		);
	});
});

describe("applyDriver — fill", () => {
	const driver: PartDriver = {
		part: "bar",
		kind: "fill",
		input: "value",
		domain: [-10, 10],
		axis: "x",
	};

	test("maps domain to fill ratio [0, 1]", () => {
		expect(applyDriver({ driver, values: { value: 0 } }).fill).toBeCloseTo(0.5);
		expect(applyDriver({ driver, values: { value: 10 } }).fill).toBeCloseTo(1);
		expect(applyDriver({ driver, values: { value: -10 } }).fill).toBeCloseTo(0);
	});

	test("clamps beyond domain", () => {
		expect(applyDriver({ driver, values: { value: 99 } }).fill).toBeCloseTo(1);
		expect(applyDriver({ driver, values: { value: -99 } }).fill).toBeCloseTo(0);
	});

	test("NaN input holds the previous fill", () => {
		const previous: PartState = { part: "bar", fill: 0.25 };
		expect(
			applyDriver({ driver, values: { value: Number.NaN }, previous }).fill,
		).toBeCloseTo(0.25);
	});
});

describe("convertUnit", () => {
	test("speed conversions", () => {
		expect(convertUnit({ value: 10, from: "m/s", to: "km/h" })).toBeCloseTo(36);
		expect(convertUnit({ value: 10, from: "m/s", to: "mph" })).toBeCloseTo(
			22.3693,
			3,
		);
	});

	test("altitude conversions", () => {
		expect(convertUnit({ value: 100, from: "m", to: "ft" })).toBeCloseTo(
			328.084,
			2,
		);
	});

	test("temperature conversions", () => {
		expect(convertUnit({ value: 100, from: "°C", to: "°F" })).toBeCloseTo(212);
		expect(convertUnit({ value: 0, from: "°C", to: "°F" })).toBeCloseTo(32);
	});

	test("power conversions", () => {
		expect(convertUnit({ value: 1500, from: "W", to: "kW" })).toBeCloseTo(1.5);
	});

	test("same unit is identity", () => {
		expect(convertUnit({ value: 7, from: "m/s", to: "m/s" })).toBe(7);
	});
});

describe("formatGaugeDateTime", () => {
	test("formats UTC with zero-padded fixed lookup (no locale)", () => {
		expect(formatGaugeDateTime(Date.UTC(2026, 0, 2, 3, 4, 5))).toBe(
			"2026-01-02 03:04:05",
		);
	});
});

describe("applyDrivers unit system", () => {
	test("auto:speed converts per element unit system", () => {
		const driver: PartDriver = {
			part: "value",
			kind: "text",
			input: "value",
			format: "number",
			dp: 0,
			convert: { from: "m/s", to: "auto:speed" },
			unitSuffix: true,
			displayUnit: "auto:speed",
		};
		const metric = applyDrivers({ drivers: [driver], values: { value: 10 } });
		expect(metric[0]?.text).toBe("36 km/h");
		const imperial = applyDrivers({
			drivers: [driver],
			values: { value: 10 },
			unitSystem: "imperial",
		});
		expect(imperial[0]?.text).toBe("22 mph");
	});
});
