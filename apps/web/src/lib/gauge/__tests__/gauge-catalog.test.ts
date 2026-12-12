import { describe, expect, test } from "bun:test";
import {
	GAUGE_CATALOG,
	validateGaugeDefinition,
	registerDefaultGauges,
} from "../gauge-catalog";
import { DEFAULT_MOTION_ATTITUDE_PROPS } from "../motion-attitude";

describe("gauge catalog", () => {
	test("all bundled definitions pass validation", () => {
		expect(() => registerDefaultGauges()).not.toThrow();
	});

	test("rejects a driver referencing a missing part", () => {
		const base = GAUGE_CATALOG["gauge-speed"];
		const error = validateGaugeDefinition({
			definition: {
				...base,
				drivers: [
					{
						part: "nonexistent",
						kind: "text",
						input: "value",
						format: "number",
					},
				],
			},
		});
		expect(error).toContain("nonexistent");
	});

	test("rejects a driver referencing a missing input slot", () => {
		const base = GAUGE_CATALOG["gauge-speed"];
		const error = validateGaugeDefinition({
			definition: {
				...base,
				drivers: [
					{ part: "value", kind: "text", input: "ghost", format: "number" },
				],
			},
		});
		expect(error).toContain("ghost");
	});

	test("rejects default bindings to unknown slots", () => {
		const base = GAUGE_CATALOG["gauge-speed"];
		const error = validateGaugeDefinition({
			definition: {
				...base,
				defaultBindings: { phantom: "speed" },
			},
		});
		expect(error).toContain("phantom");
	});

	test("P1 widgets pin gpx2video geometry parameters", () => {
		const speed = GAUGE_CATALOG["gauge-speed"];
		const rotate = speed.drivers.find((d) => d.kind === "rotate");
		expect(rotate).toMatchObject({
			domain: [0, 100],
			range: [210, 510], // 300° sweep, gap at bottom (gpx2video orientation)
			convert: { from: "m/s", to: "auto:speed" },
		});
		const grade = GAUGE_CATALOG["gauge-grade"];
		const fill = grade.drivers.find((d) => d.kind === "fill");
		expect(fill).toMatchObject({ domain: [-20, 20], axis: "x" });
		const compass = GAUGE_CATALOG["gauge-compass"];
		expect(compass.defaultBindings).toEqual({
			value: "heading",
			fix: "gps-fix",
		});
	});
	test("motion attitude is a 512px source-pose gauge with appearance defaults and no scalar inputs", () => {
		const motion = GAUGE_CATALOG["motion-attitude"];
		expect(motion).toMatchObject({
			id: "motion-attitude",
			thumb: "/gauges/motion-attitude.svg",
			size: { width: 512, height: 512 },
			inputs: [],
			drivers: [],
			defaultBindings: {},
		});
		expect(motion.props?.map(({ id, default: value }) => [id, value])).toEqual(
			Object.entries(DEFAULT_MOTION_ATTITUDE_PROPS),
		);
		expect(validateGaugeDefinition({ definition: motion })).toBeNull();
	});
	test("relative stabilization is a source-bound procedural gauge", () => {
		const relative = GAUGE_CATALOG["motion-relative"];
		expect(relative).toMatchObject({
			id: "motion-relative",
			inputs: [],
			drivers: [],
			defaultBindings: {},
			size: { width: 512, height: 512 },
		});
		expect(validateGaugeDefinition({ definition: relative })).toBeNull();
	});
});
