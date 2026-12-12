import { describe, expect, test } from "bun:test";
import {
	computeObserverQuaternion,
	computeGlobeViewRotation,
	clampGlobeZoom,
} from "./globe-math";
import type { PanoramaViewAdapter } from "@rimecut/plugin-panorama/runtime";

function mat3Det(mCol: readonly number[]): number {
	// mCol is column-major: col 0 is m[0..3], col 1 is m[3..6], col 2 is m[6..9]
	const [c0x, c0y, c0z, c1x, c1y, c1z, c2x, c2y, c2z] = mCol;
	return (
		c0x * (c1y * c2z - c1z * c2y) -
		c1x * (c0y * c2z - c0z * c2y) +
		c2x * (c0y * c1z - c0z * c1y)
	);
}

function mulMatRay(
	mCol: readonly number[],
	ray: readonly [number, number, number],
): [number, number, number] {
	// mCol is column-major: M * [x, y, z] = col0*x + col1*y + col2*z
	return [
		mCol[0] * ray[0] + mCol[3] * ray[1] + mCol[6] * ray[2],
		mCol[1] * ray[0] + mCol[4] * ray[1] + mCol[7] * ray[2],
		mCol[2] * ray[0] + mCol[5] * ray[1] + mCol[8] * ray[2],
	];
}

describe("globe-math", () => {
	test("computeObserverQuaternion produces identity at 0,0 and remains normalized", () => {
		const q0 = computeObserverQuaternion(0, 0);
		expect(q0[0]).toBeCloseTo(1, 5);
		expect(q0[1]).toBeCloseTo(0, 5);
		expect(q0[2]).toBeCloseTo(0, 5);
		expect(q0[3]).toBeCloseTo(0, 5);

		const qRot = computeObserverQuaternion(45, -30);
		const norm = Math.hypot(...qRot);
		expect(norm).toBeCloseTo(1, 5);
	});

	test("clampGlobeZoom restricts zoom to finite bounds [0.65, 1.5]", () => {
		expect(clampGlobeZoom(undefined)).toBe(1.0);
		expect(clampGlobeZoom(Number.NaN)).toBe(1.0);
		expect(clampGlobeZoom(-5)).toBe(0.65);
		expect(clampGlobeZoom(0.001)).toBe(0.65);
		expect(clampGlobeZoom(0.5)).toBe(0.65);
		expect(clampGlobeZoom(15)).toBe(1.5);
		expect(clampGlobeZoom(1.2)).toBe(1.2);
	});

	test("computeGlobeViewRotation for ERP has det=+1 and identity at pose(0,0,0)", () => {
		const erpAdapter: PanoramaViewAdapter = {
			panDirection: 1,
			preView: [1, 0, 0, 0, 1, 0, 0, 0, 1],
		};
		const m0 = computeGlobeViewRotation({
			pose: { pan: 0, tilt: 0, roll: 0 },
			adapter: erpAdapter,
		});
		expect(mat3Det(m0)).toBeCloseTo(1, 5);
		const forwardRay = mulMatRay(m0, [0, 0, 1]);
		expect(forwardRay[0]).toBeCloseTo(0, 5);
		expect(forwardRay[1]).toBeCloseTo(0, 5);
		expect(forwardRay[2]).toBeCloseTo(1, 5);

		// Pan 90 degrees
		const mPan90 = computeGlobeViewRotation({
			pose: { pan: 90, tilt: 0, roll: 0 },
			adapter: erpAdapter,
		});
		expect(mat3Det(mPan90)).toBeCloseTo(1, 5);
		const pannedRay = mulMatRay(mPan90, [0, 0, 1]);
		expect(pannedRay[0]).toBeCloseTo(-1, 5);
		expect(pannedRay[1]).toBeCloseTo(0, 5);
		expect(pannedRay[2]).toBeCloseTo(0, 5);
	});

	test("computeGlobeViewRotation for MEI (preView FLIP_X) has det=+1 and identity at pose(0,0,0)", () => {
		const meiAdapter: PanoramaViewAdapter = {
			panDirection: 1,
			preView: [-1, 0, 0, 0, 1, 0, 0, 0, 1],
		};
		const m0 = computeGlobeViewRotation({
			pose: { pan: 0, tilt: 0, roll: 0 },
			adapter: meiAdapter,
		});
		expect(mat3Det(m0)).toBeCloseTo(1, 5);
		const forwardRay = mulMatRay(m0, [0, 0, 1]);
		expect(forwardRay[0]).toBeCloseTo(0, 5);
		expect(forwardRay[1]).toBeCloseTo(0, 5);
		expect(forwardRay[2]).toBeCloseTo(1, 5);

		// MEI ray invariant check:
		// Pan +90 should turn the camera right, producing ray [+1, 0, 0] in MEI ERP space
		const mPan90 = computeGlobeViewRotation({
			pose: { pan: 90, tilt: 0, roll: 0 },
			adapter: meiAdapter,
		});
		expect(mat3Det(mPan90)).toBeCloseTo(1, 5);
		const pannedRay = mulMatRay(mPan90, [0, 0, 1]);
		expect(pannedRay[0]).toBeCloseTo(1, 5);
		expect(pannedRay[1]).toBeCloseTo(0, 5);
		expect(pannedRay[2]).toBeCloseTo(0, 5);

		// Tilt +45 should rotate pitch upwards
		const mTilt45 = computeGlobeViewRotation({
			pose: { pan: 0, tilt: 45, roll: 0 },
			adapter: meiAdapter,
		});
		const tiltedRay = mulMatRay(mTilt45, [0, 0, 1]);
		expect(tiltedRay[0]).toBeCloseTo(0, 5);
		expect(tiltedRay[1]).toBeCloseTo(Math.SQRT1_2, 5);
		expect(tiltedRay[2]).toBeCloseTo(Math.SQRT1_2, 5);
	});

	test("computeGlobeViewRotation for Double-Sphere (panDirection -1) has det=+1 and identity at pose(0,0,0)", () => {
		const dsAdapter: PanoramaViewAdapter = {
			panDirection: -1,
			preView: [1, 0, 0, 0, 1, 0, 0, 0, 1],
		};
		const m0 = computeGlobeViewRotation({
			pose: { pan: 0, tilt: 0, roll: 0 },
			adapter: dsAdapter,
		});
		expect(mat3Det(m0)).toBeCloseTo(1, 5);
		const forwardRay = mulMatRay(m0, [0, 0, 1]);
		expect(forwardRay[0]).toBeCloseTo(0, 5);
		expect(forwardRay[1]).toBeCloseTo(0, 5);
		expect(forwardRay[2]).toBeCloseTo(1, 5);

		// Double-Sphere ray invariant check:
		// Pan +90 with panDirection=-1 should produce [+1, 0, 0]
		const mPan90 = computeGlobeViewRotation({
			pose: { pan: 90, tilt: 0, roll: 0 },
			adapter: dsAdapter,
		});
		expect(mat3Det(mPan90)).toBeCloseTo(1, 5);
		const pannedRay = mulMatRay(mPan90, [0, 0, 1]);
		expect(pannedRay[0]).toBeCloseTo(1, 5);
		expect(pannedRay[1]).toBeCloseTo(0, 5);
		expect(pannedRay[2]).toBeCloseTo(0, 5);

		// Tilt +45 should rotate pitch
		const mTilt45 = computeGlobeViewRotation({
			pose: { pan: 0, tilt: 45, roll: 0 },
			adapter: dsAdapter,
		});
		const tiltedRay = mulMatRay(mTilt45, [0, 0, 1]);
		expect(tiltedRay[0]).toBeCloseTo(0, 5);
		expect(tiltedRay[1]).toBeCloseTo(Math.SQRT1_2, 5);
		expect(tiltedRay[2]).toBeCloseTo(Math.SQRT1_2, 5);
	});
});
