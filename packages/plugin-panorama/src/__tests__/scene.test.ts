import { describe, expect, it } from "bun:test";
import { getStabilizationTargetBasis } from "../scene";

type Quaternion = [number, number, number, number];
type Vec3 = [number, number, number];

function multiplyQuaternion(a: Quaternion, b: Quaternion): Quaternion {
	return [
		a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
		a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
		a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
		a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
	];
}

function conjugate(q: Quaternion): Quaternion {
	return [q[0], -q[1], -q[2], -q[3]];
}

function rotate(q: Quaternion, v: Vec3): Vec3 {
	const result = multiplyQuaternion(
		multiplyQuaternion(q, [0, ...v]),
		conjugate(q),
	);
	return [result[1], result[2], result[3]];
}

function flipX([x, y, z]: Vec3): Vec3 {
	return [-x, y, z];
}

function expectVecClose(actual: Vec3, expected: Vec3): void {
	for (let i = 0; i < 3; i++) expect(actual[i]).toBeCloseTo(expected[i], 12);
}

describe("getStabilizationTargetBasis", () => {
	it("derives the EIS target rotation from per-lens geometry", () => {
		const dji = getStabilizationTargetBasis("dji", {
			projectionModel: "equidistant",
			primary: {} as never,
			secondary: {} as never,
			secondaryToPrimaryQ: [0.999995059, 0.000772324, -0.00031383, 0.003031002],
		});
		expect(dji?.[2]).toBeCloseTo(-0.999995059);
	});

	it("consumes explicit generic targetBasis metadata when provided", () => {
		const halfSqrt = Math.SQRT1_2;
		const basis = getStabilizationTargetBasis(undefined, {
			projectionModel: "mei",
			primary: {} as never,
			secondary: {} as never,
			secondaryToPrimaryQ: [1, 0, 0, 0],
			targetBasis: [halfSqrt, 0, halfSqrt, 0],
		} as never);

		expect(basis).toEqual([halfSqrt, 0, halfSqrt, 0]);
	});

	it("returns undefined when extrinsics are incomplete and no targetBasis is present", () => {
		const basis = getStabilizationTargetBasis(undefined, {
			projectionModel: "mei",
			primary: {} as never,
			secondary: {} as never,
			secondaryToPrimaryQ: [1, 0, 0, 0],
			primaryWorldToCameraQ: [Math.SQRT1_2, 0, Math.SQRT1_2, 0],
		});

		expect(basis).toBeUndefined();
	});

	it("derives target basis from complete world-to-camera rotations when targetBasis is absent", () => {
		const basis = getStabilizationTargetBasis(undefined, {
			projectionModel: "double-sphere",
			primary: {} as never,
			secondary: {} as never,
			secondaryToPrimaryQ: [1, 0, 0, 0],
			primaryWorldToCameraQ: [1, 0, 0, 0],
			secondaryWorldToCameraQ: [0, 0, 1, 0],
		});
		expect(basis).toBeDefined();
		expect(basis?.[2]).toBeCloseTo(-1);
	});

	it("moves RIMV MEI stabilization into the absolute world projection basis", () => {
		const halfSqrt = Math.SQRT1_2;
		const basis = getStabilizationTargetBasis("rimelynx", {
			projectionModel: "mei",
			primary: {} as never,
			secondary: {} as never,
			secondaryToPrimaryQ: [1, 0, 0, 0],
			primaryWorldToCameraQ: [halfSqrt, 0, halfSqrt, 0],
			secondaryWorldToCameraQ: [1, 0, 0, 0],
		});

		// A = FLIP_X * Ry(-90 deg) * FLIP_X = Ry(90 deg).
		expect(basis?.[0]).toBeCloseTo(halfSqrt);
		expect(basis?.[1]).toBeCloseTo(0);
		expect(basis?.[2]).toBeCloseTo(halfSqrt);
		expect(basis?.[3]).toBeCloseTo(0);
	});

	it("keeps RIMV MEI projection and stabilization on the legacy basis when extrinsics are incomplete", () => {
		const basis = getStabilizationTargetBasis("rimelynx", {
			projectionModel: "mei",
			primary: {} as never,
			secondary: {} as never,
			secondaryToPrimaryQ: [1, 0, 0, 0],
			primaryWorldToCameraQ: [Math.SQRT1_2, 0, Math.SQRT1_2, 0],
		});

		expect(basis).toBeUndefined();
	});

	it("preserves Image_new(d) = Image_old(R0 d) for RIMV MEI stabilization", () => {
		const axisAngle = (axis: Vec3, radians: number): Quaternion => {
			const scale = Math.sin(radians / 2);
			return [
				Math.cos(radians / 2),
				...axis.map((v) => v * scale),
			] as Quaternion;
		};
		const r0 = multiplyQuaternion(
			axisAngle([1, 0, 0], 0.63),
			axisAngle([0, 1, 0], -0.41),
		);
		const r1 = multiplyQuaternion(
			axisAngle([0, 1, 0], 0.29),
			axisAngle([0, 0, 1], -0.22),
		);
		const rearFlip = axisAngle([0, 1, 0], Math.PI);
		const qOld = axisAngle([0, 0, 1], 0.37);
		const basis = getStabilizationTargetBasis("rimelynx", {
			projectionModel: "mei",
			primary: {} as never,
			secondary: {} as never,
			secondaryToPrimaryQ: [1, 0, 0, 0],
			primaryWorldToCameraQ: r0,
			secondaryWorldToCameraQ: r1,
		}) as Quaternion;
		const qNew = multiplyQuaternion(
			multiplyQuaternion(basis, qOld),
			conjugate(basis),
		);
		const d: Vec3 = [0.23, -0.48, 0.71];

		const newWorldRay = flipX(rotate(conjugate(qNew), flipX(d)));
		const oldWorldRayAtR0d = flipX(
			rotate(conjugate(qOld), flipX(rotate(r0, d))),
		);
		const newFrontRay = rotate(r0, newWorldRay);
		const oldFrontRayAtR0d = oldWorldRayAtR0d;
		const newRearRay = rotate(rearFlip, rotate(r1, newWorldRay));
		const oldRearRayAtR0d = rotate(
			rearFlip,
			rotate(r1, rotate(conjugate(r0), oldWorldRayAtR0d)),
		);

		expectVecClose(newFrontRay, oldFrontRayAtR0d);
		expectVecClose(newRearRay, oldRearRayAtR0d);
	});

	it("derives the basis for MEI calibration with world camera poses", () => {
		const basis = getStabilizationTargetBasis("insta360", {
			projectionModel: "mei",
			primary: {} as never,
			secondary: {} as never,
			secondaryToPrimaryQ: [1, 0, 0, 0],
			primaryWorldToCameraQ: [1, 0, 0, 0],
			secondaryWorldToCameraQ: [0, 0, 1, 0],
		});

		expect(basis?.[0]).toBe(0);
		expect(basis?.[2]).toBe(-1);
	});
});
