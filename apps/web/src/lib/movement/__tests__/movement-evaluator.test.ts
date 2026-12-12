import { describe, expect, test } from "bun:test";
import {
	evaluateMovement,
	evaluateDiscreteMovement,
	resolveMovementParam,
	sampleCubicBezier,
	splitMovementsAtTime,
} from "../evaluator";
import type { MovementKey, MovementPreset, MovementRange } from "@rimecut/api";
import {
	validateMovementKey,
	validateMovementPreset,
	validateMovementRange,
} from "@rimecut/api";

describe("Movement Evaluation and Invariants", () => {
	test("unified movements hold endpoints and preserve eased gaps through splits", () => {
		const range = (
			id: string,
			startTime: number,
			from: number,
			to: number,
		): MovementRange => ({
			id,
			presetId: id,
			label: id,
			startTime,
			duration: 120_000,
			curveStart: 0,
			curveEnd: 1,
			transitionEasing: [0.2, 0, 0.8, 1],
			channels: {
				"panorama.fov": [
					{ time: 0, value: from },
					{ time: 1, value: to },
				],
			},
			params: { "panorama.mode": "little-planet" },
		});
		const movements = [
			range("a", 120_000, 100, 140),
			range("b", 480_000, 220, 300),
		];
		const value = (
			ranges: readonly MovementRange[] | undefined,
			time: number,
		) =>
			evaluateMovement({
				movements: ranges,
				propertyPath: "panorama.fov",
				localTime: time,
			});
		expect(value(movements, 0)).toBe(100);
		expect(value(movements, 700_000)).toBe(300);
		expect(value(movements, 360_000)).toBeCloseTo(180, 4);
		for (const cut of [60_000, 180_000, 300_000, 540_000]) {
			const { leftMovements, rightMovements } = splitMovementsAtTime({
				movements,
				splitTime: cut,
			});
			for (const time of [0, cut / 2, cut])
				expect(value(leftMovements, time)).toBeCloseTo(
					value(movements, time) ?? NaN,
					4,
				);
			for (const time of [0, 30_000, 240_000, 600_000])
				expect(value(rightMovements, time)).toBeCloseTo(
					value(movements, cut + time) ?? NaN,
					4,
				);
		}
	});
	test("preserves unbounded angle values (>360 degrees and negative angles)", () => {
		const keys: MovementKey[] = [
			{ time: 0, value: 0 },
			{ time: 0.5, value: 720 },
			{ time: 1.0, value: -180 },
		];
		const movements: MovementRange[] = [
			{
				id: "range-angles",
				presetId: "preset-angles",
				label: "Angles",
				startTime: 0,
				duration: 120_000,
				curveStart: 0,
				curveEnd: 1,
				channels: { "panorama.pan": keys },
				params: {},
			},
		];

		// At start
		expect(
			resolveMovementParam({
				movements,
				propertyPath: "panorama.pan",
				localTime: 0,
				fallbackValue: 0,
			}),
		).toBe(0);

		// At 25% (halfway to 720) -> 360 degrees
		expect(
			resolveMovementParam({
				movements,
				propertyPath: "panorama.pan",
				localTime: 30_000,
				fallbackValue: 0,
			}),
		).toBe(360);

		// At 50% -> exactly 720 degrees
		expect(
			resolveMovementParam({
				movements,
				propertyPath: "panorama.pan",
				localTime: 60_000,
				fallbackValue: 0,
			}),
		).toBe(720);

		// At 100% -> -180 degrees
		expect(
			resolveMovementParam({
				movements,
				propertyPath: "panorama.pan",
				localTime: 120_000,
				fallbackValue: 0,
			}),
		).toBe(-180);
	});

	test("evaluates cubic bezier easing correctly", () => {
		// Linear easing
		expect(sampleCubicBezier([0, 0, 1, 1], 0.5)).toBeCloseTo(0.5, 4);

		// Ease-in: slope is flatter early, so progress at 0.5 is < 0.5
		const easeInVal = sampleCubicBezier([0.42, 0, 1, 1], 0.5);
		expect(easeInVal).toBeLessThan(0.5);

		// Ease-out: slope is steeper early, so progress at 0.5 is > 0.5
		const easeOutVal = sampleCubicBezier([0, 0, 0.58, 1], 0.5);
		expect(easeOutVal).toBeGreaterThan(0.5);
	});

	test("duration scales normalized curve rather than destructively rewriting keyframes", () => {
		const keys: MovementKey[] = [
			{ time: 0, value: 10 },
			{ time: 1, value: 50 },
		];
		// 1 second duration
		const range1s: MovementRange = {
			id: "range-1",
			presetId: "p1",
			label: "Scale",
			startTime: 0,
			duration: 120_000,
			curveStart: 0,
			curveEnd: 1,
			channels: { "panorama.fov": keys },
			params: {},
		};
		// Value at 0.5s (60,000 ticks) is 30
		expect(
			evaluateMovement({
				movements: [range1s],
				propertyPath: "panorama.fov",
				localTime: 60_000,
			}),
		).toBe(30);

		// Scale duration to 2 seconds (240,000 ticks) without altering keys
		const range2s: MovementRange = {
			...range1s,
			duration: 240_000,
		};
		// Value at 0.5s is now 25% of curve: 10 + 0.25 * 40 = 20
		expect(
			evaluateMovement({
				movements: [range2s],
				propertyPath: "panorama.fov",
				localTime: 60_000,
			}),
		).toBe(20);
		// Value at 1.0s (120,000 ticks) is 50% of curve: 30
		expect(
			evaluateMovement({
				movements: [range2s],
				propertyPath: "panorama.fov",
				localTime: 120_000,
			}),
		).toBe(30);
	});

	test("holds output after range ends until next range or indefinitely", () => {
		const movements: MovementRange[] = [
			{
				id: "r1",
				presetId: "p1",
				label: "Range 1",
				startTime: 10_000,
				duration: 20_000, // ends at 30_000
				curveStart: 0,
				curveEnd: 1,
				channels: {
					"panorama.pan": [
						{ time: 0, value: 100 },
						{ time: 1, value: 200 },
					],
				},
				params: { "panorama.mode": "little-planet" },
			},
			{
				id: "r2",
				presetId: "p2",
				label: "Range 2",
				startTime: 60_000, // starts at 60_000
				duration: 20_000,
				curveStart: 0,
				curveEnd: 1,
				channels: {
					"panorama.pan": [
						{ time: 0, value: 300 },
						{ time: 1, value: 400 },
					],
				},
				params: { "panorama.mode": "little-planet" },
			},
		];

		// Before first range: hold its initial value.
		expect(
			evaluateMovement({
				movements,
				propertyPath: "panorama.pan",
				localTime: 5_000,
			}),
		).toBe(100);
		expect(
			evaluateDiscreteMovement({
				movements,
				propertyPath: "panorama.mode",
				localTime: 5_000,
			}),
		).toBe("little-planet");

		// Gap midpoint interpolates between adjacent ranges.
		expect(
			evaluateMovement({
				movements,
				propertyPath: "panorama.pan",
				localTime: 45_000,
			}),
		).toBeCloseTo(250, 4);
		expect(
			evaluateDiscreteMovement({
				movements,
				propertyPath: "panorama.mode",
				localTime: 45_000,
			}),
		).toBe("little-planet");

		// In range r2 (time = 70_000): evaluates r2
		expect(
			evaluateMovement({
				movements,
				propertyPath: "panorama.pan",
				localTime: 70_000,
			}),
		).toBe(350);
		expect(
			evaluateDiscreteMovement({
				movements,
				propertyPath: "panorama.mode",
				localTime: 70_000,
			}),
		).toBe("little-planet");

		// After last range (time = 100_000): holds r2 terminal output
		expect(
			evaluateMovement({
				movements,
				propertyPath: "panorama.pan",
				localTime: 100_000,
			}),
		).toBe(400);
		expect(
			evaluateDiscreteMovement({
				movements,
				propertyPath: "panorama.mode",
				localTime: 100_000,
			}),
		).toBe("little-planet");
	});

	test("preserves movement continuity across split cuts", () => {
		const originalRange: MovementRange = {
			id: "orig-range",
			presetId: "pan-preset",
			label: "Pan",
			startTime: 0,
			duration: 100_000,
			curveStart: 0,
			curveEnd: 1,
			channels: {
				"panorama.pan": [
					{ time: 0, value: 0 },
					{ time: 1, value: 100 },
				],
			},
			params: {},
		};

		// Split in the middle at splitTime = 40,000 ticks
		const { leftMovements, rightMovements } = splitMovementsAtTime({
			movements: [originalRange],
			splitTime: 40_000,
		});

		if (!leftMovements || !rightMovements) {
			throw new Error("Expected split movement ranges on both sides");
		}
		expect(leftMovements).toHaveLength(1);
		expect(rightMovements).toHaveLength(1);

		const left = leftMovements[0];
		const right = rightMovements[0];
		if (!left || !right) {
			throw new Error("Expected one movement range on each side");
		}

		// Left range ends at 40,000; curveEnd = 0.4
		expect(left.startTime).toBe(0);
		expect(left.duration).toBe(40_000);
		expect(left.curveStart).toBe(0);
		expect(left.curveEnd).toBeCloseTo(0.4, 5);

		// Right range starts at 0 (local to right clip); duration = 60,000; curveStart = 0.4
		expect(right.startTime).toBe(0);
		expect(right.duration).toBe(60_000);
		expect(right.curveStart).toBeCloseTo(0.4, 5);
		expect(right.curveEnd).toBe(1.0);

		// Value at the end of left clip (localTime = 40_000)
		const leftTerminalVal = evaluateMovement({
			movements: leftMovements,
			propertyPath: "panorama.pan",
			localTime: 40_000,
		});

		// Value at the beginning of right clip (localTime = 0)
		const rightInitialVal = evaluateMovement({
			movements: rightMovements,
			propertyPath: "panorama.pan",
			localTime: 0,
		});

		// Observable continuity across the cut
		expect(leftTerminalVal).toBeCloseTo(40, 4);
		expect(rightInitialVal).toBeCloseTo(40, 4);
		expect(leftTerminalVal).toBe(rightInitialVal);
	});

	test("preserves hold continuity across cut when split occurs after movement completed", () => {
		const completedRange: MovementRange = {
			id: "completed-range",
			presetId: "pan-preset",
			label: "Pan",
			startTime: 0,
			duration: 20_000, // completed at 20,000
			curveStart: 0,
			curveEnd: 1,
			channels: {
				"panorama.pan": [
					{ time: 0, value: 50 },
					{ time: 1, value: 150 },
				],
			},
			params: { "panorama.mode": "little-planet" },
		};

		// Split happens at 50,000 ticks (after range finished at 20,000)
		const { leftMovements, rightMovements } = splitMovementsAtTime({
			movements: [completedRange],
			splitTime: 50_000,
		});

		expect(leftMovements).toHaveLength(1);
		expect(rightMovements).toHaveLength(1);

		// Left clip holds at 50,000
		expect(
			evaluateMovement({
				movements: leftMovements,
				propertyPath: "panorama.pan",
				localTime: 50_000,
			}),
		).toBe(150);

		// Right clip starts at localTime 0 and holds the same 150 value
		expect(
			evaluateMovement({
				movements: rightMovements,
				propertyPath: "panorama.pan",
				localTime: 0,
			}),
		).toBe(150);
		expect(
			evaluateDiscreteMovement({
				movements: rightMovements,
				propertyPath: "panorama.mode",
				localTime: 0,
			}),
		).toBe("little-planet");
	});

	test("splitting retains held channels omitted by later ranges", () => {
		const base: MovementRange = {
			id: "pan",
			presetId: "pan",
			label: "Pan",
			startTime: 0,
			duration: 100,
			curveStart: 0,
			curveEnd: 1,
			channels: {
				"panorama.pan": [
					{ time: 0, value: 0 },
					{ time: 1, value: 720 },
				],
			},
			params: { "panorama.mode": "little-planet" },
		};
		const tilt: MovementRange = {
			...base,
			id: "tilt",
			startTime: 200,
			channels: {
				"panorama.tilt": [
					{ time: 0, value: 0 },
					{ time: 1, value: 90 },
				],
			},
			params: {},
		};
		for (const splitTime of [250, 350]) {
			const { rightMovements } = splitMovementsAtTime({
				movements: [base, tilt],
				splitTime,
			});
			expect(
				evaluateMovement({
					movements: rightMovements,
					propertyPath: "panorama.pan",
					localTime: 0,
				}),
			).toBe(720);
			expect(
				evaluateMovement({
					movements: rightMovements,
					propertyPath: "panorama.tilt",
					localTime: 0,
				}),
			).toBe(splitTime === 250 ? 45 : 90);
			expect(
				evaluateDiscreteMovement({
					movements: rightMovements,
					propertyPath: "panorama.mode",
					localTime: 0,
				}),
			).toBe("little-planet");
		}
	});

	test("validates movement ranges and presets at boundary", () => {
		const validKey: MovementKey = { time: 0.5, value: 45 };
		validateMovementKey(validKey);

		// Key time out of [0, 1] throws
		expect(() => validateMovementKey({ time: 1.5, value: 0 })).toThrow();
		// Non-finite value throws
		expect(() => validateMovementKey({ time: 0, value: NaN })).toThrow();
		// Easing x outside [0, 1] throws
		expect(() =>
			validateMovementKey({ time: 0, value: 0, easing: [-0.1, 0, 1, 1] }),
		).toThrow();
		expect(() =>
			validateMovementKey({ time: 0, value: 0, easing: [0, 0, 1.2, 1] }),
		).toThrow();
		const validPreset: MovementPreset = {
			id: "preset-1",
			label: "Preset 1",
			category: "pan",
			duration: 120_000,
			channels: { "panorama.pan": [{ time: 0, value: 0 }] },
			params: { "panorama.mode": "little-planet" },
		};
		validateMovementPreset(validPreset);

		// Preset negative duration throws
		expect(() =>
			validateMovementPreset({ ...validPreset, duration: -100 }),
		).toThrow();
		// Preset with array as channels throws
		expect(() =>
			validateMovementPreset({ ...validPreset, channels: [] }),
		).toThrow();
		// Preset with ERP mode throws
		expect(() =>
			validateMovementPreset({
				...validPreset,
				params: { "panorama.mode": "erp" },
			}),
		).toThrow();
		// Preset with unsorted / duplicate key times throws
		expect(() =>
			validateMovementPreset({
				...validPreset,
				channels: {
					"panorama.pan": [
						{ time: 0.5, value: 10 },
						{ time: 0.2, value: 20 },
					],
				},
			}),
		).toThrow();
		expect(() =>
			validateMovementPreset({
				...validPreset,
				channels: {
					"panorama.pan": [
						{ time: 0.5, value: 10 },
						{ time: 0.5, value: 20 },
					],
				},
			}),
		).toThrow();

		// Preset with valid optional preview fields preserves validity
		validateMovementPreset({
			...validPreset,
			previewVideo: "/movements/orbit/preview.mp4",
			thumbnail: "/movements/orbit/poster.webp",
		});

		// Preset with invalid preview fields throws
		expect(() =>
			validateMovementPreset({ ...validPreset, previewVideo: "" }),
		).toThrow();
		expect(() =>
			validateMovementPreset({ ...validPreset, previewVideo: "   " }),
		).toThrow();
		expect(() =>
			validateMovementPreset({ ...validPreset, previewVideo: 123 }),
		).toThrow();
		expect(() =>
			validateMovementPreset({ ...validPreset, thumbnail: "" }),
		).toThrow();
		expect(() =>
			validateMovementPreset({ ...validPreset, thumbnail: "   " }),
		).toThrow();
		expect(() =>
			validateMovementPreset({ ...validPreset, thumbnail: 123 }),
		).toThrow();
		const validRange: MovementRange = {
			id: "range-1",
			presetId: "preset-1",
			label: "Range 1",
			startTime: 0,
			duration: 120_000,
			curveStart: 0,
			curveEnd: 1,
			channels: validPreset.channels,
			params: validPreset.params,
		};
		validateMovementRange(validRange);

		// Range curveStart > curveEnd throws
		expect(() =>
			validateMovementRange({ ...validRange, curveStart: 0.8, curveEnd: 0.2 }),
		).toThrow();
	});

	test("trimming preserves continuous movement evaluation and hold states", () => {
		const range: MovementRange = {
			id: "r1",
			presetId: "p1",
			label: "Pan",
			startTime: 0,
			duration: 100_000,
			curveStart: 0,
			curveEnd: 1,
			channels: {
				"panorama.pan": [
					{ time: 0, value: 0 },
					{ time: 1, value: 100 },
				],
			},
			params: {},
		};

		// Trim 30,000 ticks from left edge
		const { rightMovements } = splitMovementsAtTime({
			movements: [range],
			splitTime: 30_000,
		});
		expect(rightMovements).toBeDefined();
		expect(rightMovements?.[0].startTime).toBe(0);
		expect(rightMovements?.[0].duration).toBe(70_000);
		expect(rightMovements?.[0].curveStart).toBeCloseTo(0.3, 4);
		expect(rightMovements?.[0].curveEnd).toBe(1.0);

		// Trim right edge to 50,000 ticks of the trimmed clip
		const { leftMovements } = splitMovementsAtTime({
			movements: rightMovements,
			splitTime: 50_000,
		});
		expect(leftMovements).toBeDefined();
		expect(leftMovements?.[0].startTime).toBe(0);
		expect(leftMovements?.[0].duration).toBe(50_000);
		expect(leftMovements?.[0].curveStart).toBeCloseTo(0.3, 4);
		// 50,000 out of 70,000 is 5/7 of (1 - 0.3) = 0.5, so curveEnd = 0.3 + 0.5 = 0.8
		expect(leftMovements?.[0].curveEnd).toBeCloseTo(0.8, 4);
	});
});
