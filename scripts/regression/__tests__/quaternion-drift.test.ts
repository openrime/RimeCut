import { describe, expect, test } from "bun:test";
import {
	compareQuaternionSequences,
	quaternionAngularError,
} from "../quaternion-drift";

const identity = [1, 0, 0, 0] as const;
const quarterTurnZ = [Math.cos(Math.PI / 8), 0, 0, Math.sin(Math.PI / 8)] as const;

describe("quaternionAngularError", () => {
	test("returns 0 for identical unit quaternions", () => {
		expect(quaternionAngularError(identity, identity)).toBe(0);
	});

	test("returns π/4 for a 45° yaw rotation between reference and candidate", () => {
		expect(quaternionAngularError(identity, quarterTurnZ)).toBeCloseTo(
			Math.PI / 4,
			5,
		);
	});

	test("treats q and -q as the same rotation", () => {
		const negated = quarterTurnZ.map((component) => -component) as unknown as [
			number,
			number,
			number,
			number,
		];
		expect(quaternionAngularError(quarterTurnZ, negated)).toBeCloseTo(0, 5);
	});
});

describe("compareQuaternionSequences", () => {
	test("aggregates per-sample angular error into mean + p95 + max", () => {
		const reference = [identity, identity, identity, identity, identity];
		const candidate = [identity, identity, identity, identity, quarterTurnZ];
		const report = compareQuaternionSequences(reference, candidate);
		expect(report.count).toBe(5);
		expect(report.max).toBeCloseTo(Math.PI / 4, 5);
		expect(report.mean).toBeCloseTo(Math.PI / 20, 5);
		expect(report.p95).toBeCloseTo(Math.PI / 4, 5);
	});

	test("throws when sample counts disagree", () => {
		expect(() =>
			compareQuaternionSequences([identity], [identity, identity]),
		).toThrow(/sample count/);
	});
});
