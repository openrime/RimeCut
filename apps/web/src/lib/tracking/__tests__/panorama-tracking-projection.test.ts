import { describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import type { PanoramaCalibrationInput } from "@rimecut/panorama-contract";
import { directPanoramaStitchProvider } from "@rimecut/provider-panorama-direct";
import {
	displayBoundsToTrackingOutline,
	displayBoundsToTrackingBounds,
	displayPointToTrackingPoint,
	trackingBoundsToDisplayBounds,
	trackingOutlineToDisplayOutline,
	trackingPointToDisplayPoint,
	trackingPointToPanoramaAngles,
	enclosingTrackingBounds,
	type PanoramaTrackingMode,
	type PanoramaTrackingProjection,
	type PanoramaTrackingSourceModel,
} from "../panorama-tracking-projection";

const wide = {
	mode: "little-planet" as const,
	fov: 60,
	distortion: 0.6,
	aspect: 16 / 9,
};

describe("panorama tracking projection", () => {
	it("matches the Direct shader yaw and roll orientation", () => {
		const centered = displayPointToTrackingPoint(
			{ x: 0.5, y: 0.5 },
			{ ...wide, pan: 90 },
		);
		expect(centered?.x).toBeCloseTo(0.25, 10);
		expect(centered?.y).toBeCloseTo(0.5, 10);

		const upper = displayPointToTrackingPoint(
			{ x: 0.5, y: 0.4 },
			{ ...wide, roll: 90 },
		);
		expect(upper?.x).toBeLessThan(0.5);
	});
	it("round-trips projected preview coordinates through the tracking ERP latitude band", () => {
		const display = { x: 0.68, y: 0.4 };
		const tracking = displayPointToTrackingPoint(display, wide);
		if (!tracking) throw new Error("tracking point must exist");
		const restored = trackingPointToDisplayPoint(tracking, wide);
		if (!restored) throw new Error("display point must exist");
		expect(restored.x).toBeCloseTo(display.x, 5);
		expect(restored.y).toBeCloseTo(display.y, 5);
	});

	it("maps the full ERP preview latitude directly into tracking coordinates", () => {
		const erp = {
			mode: "erp" as const,
			fov: 360,
			distortion: 0,
			aspect: 2,
		};
		const tracking = displayPointToTrackingPoint({ x: 0.5, y: 0.25 }, erp);
		expect(tracking?.x).toBeCloseTo(0.5, 10);
		expect(tracking?.y).toBeCloseTo(0.25, 10);
		const display = trackingPointToDisplayPoint({ x: 0.5, y: 0.25 }, erp);
		expect(display?.x).toBeCloseTo(0.5, 10);
		expect(display?.y).toBeCloseTo(0.25, 10);
	});

	it("keeps ERP ROI bounds unchanged through tracking coordinates", () => {
		const erp = {
			mode: "erp" as const,
			fov: 360,
			distortion: 0,
			aspect: 2,
		};
		const displayBounds = { x: 0.2, y: 0.05, width: 0.3, height: 0.12 };
		const trackingBounds = displayBoundsToTrackingBounds(displayBounds, erp);
		expect(trackingBounds).not.toBeNull();
		expect(trackingBounds).toMatchObject(displayBounds);
		if (!trackingBounds) throw new Error("tracking bounds must exist");
		expect(trackingBoundsToDisplayBounds(trackingBounds, erp)).toMatchObject(
			displayBounds,
		);
	});

	it("keeps ERP polar coordinates available to tracking", () => {
		const erp = {
			mode: "erp" as const,
			fov: 360,
			distortion: 0,
			aspect: 2,
		};
		expect(displayPointToTrackingPoint({ x: 0.5, y: 0.1 }, erp)?.y).toBeCloseTo(
			0.1,
			10,
		);
	});

	it("maps drawn preview regions and tracked ERP boxes through the projection", () => {
		const displayBounds = { x: 0.58, y: 0.35, width: 0.12, height: 0.18 };
		const trackingBounds = displayBoundsToTrackingBounds(displayBounds, wide);
		expect(trackingBounds).not.toBeNull();
		if (!trackingBounds) throw new Error("tracking bounds must exist");
		const restored = trackingBoundsToDisplayBounds(trackingBounds, wide);
		if (!restored) throw new Error("restored display bounds must exist");
		expect(restored.x).toBeLessThanOrEqual(displayBounds.x);
		expect(restored.y).toBeLessThanOrEqual(displayBounds.y);
		expect(restored.x + restored.width).toBeGreaterThanOrEqual(
			displayBounds.x + displayBounds.width,
		);
		expect(restored.y + restored.height).toBeGreaterThanOrEqual(
			displayBounds.y + displayBounds.height,
		);
	});
});

describe("panorama tracking ROI outline", () => {
	it("round-trips a drawn box through ERP tracking space with no AABB widening", () => {
		// 58° tilt "wide" projection — the case where the legacy AABB chain
		// widened a 10%-wide drawn box to ~15% display width.
		const tilted = {
			mode: "little-planet" as const,
			fov: 60,
			distortion: 0.6,
			aspect: 16 / 9,
			tilt: 58,
		};
		const drawn = { x: 0.45, y: 0.45, width: 0.1, height: 0.1 };
		const outline = displayBoundsToTrackingOutline(drawn, tilted);
		if (!outline) throw new Error("tracking outline must exist");
		const restored = trackingOutlineToDisplayOutline(outline, tilted);
		if (!restored) throw new Error("display outline must exist");
		// The outline is a point-wise faithful image: every restored point
		// must sit within a hair of the drawn perimeter, and the enclosing
		// display box must not widen the drawn box.
		for (const point of restored) {
			expect(point.x).toBeGreaterThanOrEqual(drawn.x - 1e-9);
			// The perimeter includes left/right edges at the exact drawn x
			// positions; interior top/bottom points may sit between them.
			expect(point.x).toBeLessThanOrEqual(drawn.x + drawn.width + 1e-9);
		}
		const enclosing = enclosingTrackingBounds(outline);
		const legacy = displayBoundsToTrackingBounds(drawn, tilted);
		if (!enclosing || !legacy) throw new Error("enclosing AABB must exist");
		// Legacy seed bbox from the same outline must match the AABB chain.
		expect(enclosing.width).toBeCloseTo(legacy.width, 6);
		expect(enclosing.x).toBeCloseTo(legacy.x, 6);
	});

	it("keeps an unrotated ERP outline equal to the drawn perimeter", () => {
		const erp = {
			mode: "erp" as const,
			fov: 360,
			distortion: 0,
			aspect: 2,
		};
		const drawn = { x: 0.2, y: 0.05, width: 0.3, height: 0.12 };
		const outline = displayBoundsToTrackingOutline(drawn, erp);
		assert(outline);
		// Perimeter corners come through unchanged.
		expect(outline).toEqual(expect.arrayContaining([{ x: 0.2, y: 0.05 }]));
		const restored = trackingOutlineToDisplayOutline(outline, erp);
		assert(restored);
		for (const point of restored) {
			expect(point.y).toBeGreaterThanOrEqual(0.05 - 1e-9);
			expect(point.y).toBeLessThanOrEqual(0.05 + 0.12 + 1e-9);
		}
	});
});

describe("ERP seam regression", () => {
	// Panned 180°: display x=0.5 maps to tracking x=1.0 ≡ 0, so a box
	// drawn around the display center straddles the tracking seam.
	const pannedErp = {
		mode: "erp" as const,
		fov: 360,
		distortion: 0,
		aspect: 2,
		pan: 180,
	};
	const erp = {
		mode: "erp" as const,
		fov: 360,
		distortion: 0,
		aspect: 2,
	};
	const span = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
	const wrap01 = (x: number) => ((x % 1) + 1) % 1;

	it("keeps a seam-straddling drawn box narrow in tracking space", () => {
		const drawn = { x: 0.45, y: 0.4, width: 0.1, height: 0.2 };
		const outline = displayBoundsToTrackingOutline(drawn, pannedErp);
		assert(outline);
		// Chain-unwrap keeps the outline contiguous: the longitude span
		// stays ~0.1 instead of exploding to ~0.9 across the seam.
		expect(span(outline.map((p) => p.x))).toBeLessThanOrEqual(0.1 + 1e-6);
		const enclosing = enclosingTrackingBounds(outline);
		assert(enclosing);
		expect(enclosing.width).toBeLessThanOrEqual(0.1 + 1e-6);
		// Legacy `bbox` seed from the same drawn box agrees.
		const legacy = displayBoundsToTrackingBounds(drawn, pannedErp);
		assert(legacy);
		expect(legacy.width).toBeLessThanOrEqual(0.1 + 1e-6);
		// Round-trip back to display lands on the drawn interval.
		const restored = trackingOutlineToDisplayOutline(outline, pannedErp);
		assert(restored);
		for (const point of restored) {
			expect(point.x).toBeGreaterThanOrEqual(0.45 - 1e-6);
			expect(point.x).toBeLessThanOrEqual(0.55 + 1e-6);
		}
	});

	it("projects a seam-crossing tracked box as a wrapped display interval", () => {
		const tracked = { x: 0.95, y: 0.4, width: 0.1, height: 0.2 };
		const display = trackingBoundsToDisplayBounds(tracked, erp);
		assert(display);
		// Naive min/max over the wrapped corner points would read this
		// as ~0.95 wide; the seam-aware interval stays 0.1 wide and may
		// extend past 1.
		expect(display.width).toBeCloseTo(0.1, 6);
		expect(wrap01(display.x)).toBeCloseTo(0.95, 6);
	});

	it("unwraps a wrapped tracking outline back into one contiguous display chain", () => {
		// Simulate a stored tracking outline whose longitude samples wrap
		// across the seam (0.97, 0.98, 0.99, 0.00, 0.01, ...).
		const wrapped = [-0.03, -0.02, -0.01, 0, 0.01, 0.02].map((x, i) => ({
			x: wrap01(0.98 + x),
			y: 0.4 + (i % 2) * 0.1,
		}));
		const display = trackingOutlineToDisplayOutline(wrapped, erp);
		assert(display);
		expect(span(display.map((p) => p.x))).toBeLessThanOrEqual(0.1 + 1e-6);
		for (let i = 1; i < display.length; i += 1) {
			expect(Math.abs(display[i].x - display[i - 1].x)).toBeLessThan(0.5);
		}
	});
});

// Compare the independent shader reference equations with Rust/WASM tracking geometry.

const DEG_TO_RAD = Math.PI / 180;

type Vec3 = { x: number; y: number; z: number };
type Mat3 = readonly [
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number,
];
type Quat = readonly [number, number, number, number];

/**
 * WGSL `read_mat3`: `mat3x3f(vec3f(p[o..o+2]), vec3f(p[o+3..o+5]), vec3f(p[o+6..o+8]))`
 * — columns from consecutive triplets, returned here as a row-major TS matrix.
 */
function readMat3(packed: readonly number[], offset: number): Mat3 {
	return [
		packed[offset],
		packed[offset + 3],
		packed[offset + 6],
		packed[offset + 1],
		packed[offset + 4],
		packed[offset + 7],
		packed[offset + 2],
		packed[offset + 5],
		packed[offset + 8],
	];
}

function matTimesVec(m: Mat3, v: Vec3): Vec3 {
	return {
		x: m[0] * v.x + m[1] * v.y + m[2] * v.z,
		y: m[3] * v.x + m[4] * v.y + m[5] * v.z,
		z: m[6] * v.x + m[7] * v.y + m[8] * v.z,
	};
}

/**
 * WGSL `rotate_yaw_pitch_roll`: `ry * rx * rz * dir` where the matrices are
 * built from COLUMN vectors (lines 336-343):
 *   ry = mat3x3f(vec3f(cy,0,sy),  vec3f(0,1,0),  vec3f(-sy,0,cy))
 *   rx = mat3x3f(vec3f(1,0,0),    vec3f(0,cp,-sp), vec3f(0,sp,cp))
 *   rz = mat3x3f(vec3f(cr,-sr,0), vec3f(sr,cr,0), vec3f(0,0,1))
 * Angles in RADIANS (packDirectParams stores u.params[0].z/.w and [1].x in
 * radians).
 */
function rotateYawPitchRoll(
	dir: Vec3,
	yaw: number,
	pitch: number,
	roll: number,
): Vec3 {
	const cy = Math.cos(yaw),
		sy = Math.sin(yaw);
	const cp = Math.cos(pitch),
		sp = Math.sin(pitch);
	const cr = Math.cos(roll),
		sr = Math.sin(roll);
	const afterRz = {
		x: cr * dir.x + sr * dir.y,
		y: -sr * dir.x + cr * dir.y,
		z: dir.z,
	};
	const afterRx = {
		x: afterRz.x,
		y: cp * afterRz.y + sp * afterRz.z,
		z: -sp * afterRz.y + cp * afterRz.z,
	};
	return {
		x: cy * afterRx.x - sy * afterRx.z,
		y: afterRx.y,
		z: sy * afterRx.x + cy * afterRx.z,
	};
}

/**
 * WGSL `quat_rotate(v, q)` where `q` is a vec4f with SCALAR `s` and vector
 * part `(qx, qy, qz)`: `qv = vec3f(q.y, q.z, q.w); t = 2*cross(qv, v);
 * return v + q.x*t + cross(qv, t)`.
 */
function quatRotateParts(
	v: Vec3,
	s: number,
	qx: number,
	qy: number,
	qz: number,
): Vec3 {
	const tx = 2 * (qy * v.z - qz * v.y);
	const ty = 2 * (qz * v.x - qx * v.z);
	const tz = 2 * (qx * v.y - qy * v.x);
	return {
		x: v.x + s * tx + (qy * tz - qz * ty),
		y: v.y + s * ty + (qz * tx - qx * tz),
		z: v.z + s * tz + (qx * ty - qy * tx),
	};
}

/** Input calibration and stabilization follow the unified output rotation. */
function worldDirection(
	packed: readonly number[],
	dirOut: Vec3,
	angles: { pan: number; tilt: number; roll: number },
	stabQuat: Quat | null,
): Vec3 {
	const hasStab = stabQuat !== null;
	const panDir = packed[101];
	let dir = matTimesVec(
		readMat3(packed, 56),
		rotateYawPitchRoll(
			dirOut,
			angles.pan * DEG_TO_RAD,
			angles.tilt * DEG_TO_RAD,
			angles.roll * DEG_TO_RAD,
		),
	);
	dir = rotateYawPitchRoll(dir, panDir < 0 ? Math.PI : 0, 0, 0);
	dir = matTimesVec(readMat3(packed, hasStab ? 65 : 83), dir);
	if (hasStab) {
		// leg applies the CONJUGATE: vec4f(q.x, -q.y, -q.z, -q.w)
		dir = quatRotateParts(
			dir,
			stabQuat[0],
			-stabQuat[1],
			-stabQuat[2],
			-stabQuat[3],
		);
	}
	return matTimesVec(readMat3(packed, hasStab ? 74 : 92), dir);
}

/**
 * `A_t⁻¹` for the forced-ERP tracking leg (angles all zero, same stab branch
 * via `sharedPacking`): `pre · ry(-yaw_t) · mid · stab_forward · post · w`.
 * pre/mid/post are diagonal ±1 (self-inverse); the stab leg applied the
 * conjugate, so its inverse applies the forward quaternion.
 */
function invertTrackingLeg(
	packed: readonly number[],
	w: Vec3,
	stabQuat: Quat | null,
): Vec3 {
	const hasStab = stabQuat !== null;
	let v = matTimesVec(readMat3(packed, hasStab ? 74 : 92), w);
	if (hasStab) {
		v = quatRotateParts(v, stabQuat[0], stabQuat[1], stabQuat[2], stabQuat[3]);
	}
	v = matTimesVec(readMat3(packed, hasStab ? 65 : 83), v);
	v = rotateYawPitchRoll(v, -(packed[101] < 0 ? Math.PI : 0), 0, 0);
	return matTimesVec(readMat3(packed, 56), v);
}

/** Independent reference for the shared shader radial modulation. */
function projectOutput(
	uv: { x: number; y: number },
	mode: PanoramaTrackingMode,
	fov: number,
	correction: number,
	aspect: number,
): Vec3 {
	if (mode === "erp") {
		const lon = (uv.x - 0.5) * 2 * Math.PI;
		const lat = (uv.y - 0.5) * Math.PI;
		return {
			x: Math.sin(lon) * Math.cos(lat),
			y: Math.sin(lat),
			z: Math.cos(lon) * Math.cos(lat),
		};
	}
	const e = correction;
	const theta = (fov * DEG_TO_RAD) / 2;
	const extent = Math.sin(theta) / (Math.cos(theta) + e);
	const x = (2 * uv.x - 1) * extent;
	const y = ((2 * uv.y - 1) * extent) / aspect;
	const r2 = x * x + y * y;
	const lambda = (e + Math.sqrt(1 + (1 - e * e) * r2)) / (1 + r2);
	return { x: lambda * x, y: lambda * y, z: lambda - e };
}

/** WGSL `equirect_uv` verbatim. */
function equirectUV(dir: Vec3): { x: number; y: number } {
	const lon = Math.atan2(dir.x, dir.z);
	const lat = Math.asin(Math.max(-1, Math.min(1, dir.y)));
	return { x: lon / (2 * Math.PI) + 0.5, y: 0.5 + lat / Math.PI };
}

function longitudeDelta(a: number, b: number): number {
	return ((((a - b) % 1) + 1.5) % 1) - 0.5;
}

const perLens = (fx: number, xi: number) => ({
	fx,
	fy: fx,
	cx: 720,
	cy: 720,
	xi,
	radialDistortion: [0.01, -0.02],
	tangentialDistortion: [],
	calibWidth: 1440,
	calibHeight: 1440,
});

const meiInput: PanoramaCalibrationInput = {
	dualLens: {
		projectionModel: "mei",
		primary: perLens(500, 0.35),
		secondary: perLens(498, 0.34),
		secondaryToPrimaryQ: [1, 0, 0, 0],
	},
};

const doubleSphereInput: PanoramaCalibrationInput = {
	dualLens: {
		projectionModel: "double-sphere",
		primary: {
			...perLens(681.5, -0.1246),
			alpha: 0.5654,
			calibWidth: 2880,
			calibHeight: 2880,
		},
		secondary: {
			...perLens(681.2, -0.125),
			alpha: 0.566,
			calibWidth: 2880,
			calibHeight: 2880,
		},
		secondaryToPrimaryQ: [-0.008, -0.001, 0.999, -0.017],
		primaryWorldToCameraQ: [1, 0, 0, 0],
		secondaryWorldToCameraQ: [-0.008, -0.001, 0.999, -0.017],
	},
};

describe("golden: packed Direct WGSL chain parity", () => {
	const rawStab: Quat = [0.9, 0.2, -0.15, 0.35];
	const stabLen = Math.hypot(rawStab[0], rawStab[1], rawStab[2], rawStab[3]);
	const stab: Quat = rawStab.map((v) => v / stabLen) as unknown as Quat;

	const cases: ReadonlyArray<{
		kind: PanoramaTrackingSourceModel;
		input: PanoramaCalibrationInput;
	}> = [
		{ kind: "equirectangular", input: {} },
		{ kind: "equidistant", input: { sourceDevice: "dji" } },
		{ kind: "mei", input: meiInput },
		{ kind: "double-sphere", input: doubleSphereInput },
	];
	const modes: ReadonlyArray<{
		mode: PanoramaTrackingMode;
		fov: number;
	}> = [
		{ mode: "erp", fov: 360 },
		{ mode: "little-planet", fov: 230 },
		{ mode: "little-planet", fov: 160 },
		{ mode: "little-planet", fov: 60 },
		{ mode: "little-planet", fov: 90 },
	];
	const angleSets = [
		{ pan: 30, tilt: 10, roll: 15 },
		{ pan: -40, tilt: 0, roll: 0 },
		{ pan: 0, tilt: 25, roll: -20 },
		{ pan: 137, tilt: -33, roll: 71 },
	];
	const points = [
		{ x: 0.5, y: 0.4 },
		{ x: 0.42, y: 0.55 },
		{ x: 0.6, y: 0.35 },
	];

	for (const { kind, input } of cases) {
		it(`matches the shader ray chain for ${kind} sources`, () => {
			const calibration = directPanoramaStitchProvider.createCalibration(input);
			expect(calibration.kind).toBe(kind);
			const packed = calibration.packed;
			const sourceModel: PanoramaTrackingSourceModel = calibration.kind;
			for (const { mode, fov } of modes) {
				for (const angles of angleSets) {
					for (const stabQuat of [null, stab] as const) {
						for (const point of points) {
							const dirOut = projectOutput(point, mode, fov, 0.5, 16 / 9);
							const world = worldDirection(packed, dirOut, angles, stabQuat);
							const expected = equirectUV(
								invertTrackingLeg(packed, world, stabQuat),
							);
							const actual = displayPointToTrackingPoint(point, {
								mode,
								fov,
								distortion: 0.5,
								aspect: 16 / 9,
								pan: angles.pan,
								tilt: angles.tilt,
								roll: angles.roll,
								sourceModel,
							});
							assert(actual);
							expect(
								Math.abs(longitudeDelta(actual.x, expected.x)),
							).toBeLessThan(1e-6);
							expect(Math.abs(actual.y - expected.y)).toBeLessThan(1e-6);
						}
					}
				}
			}
		});
	}

	it("cancels the shared stab quaternion between display and tracking legs", () => {
		const packed = directPanoramaStitchProvider.createCalibration({
			sourceDevice: "dji",
		}).packed;
		const dirOut = projectOutput(
			{ x: 0.5, y: 0.4 },
			"little-planet",
			60,
			0.5,
			16 / 9,
		);
		const angles = { pan: 30, tilt: 10, roll: 15 };
		const withStab = equirectUV(
			invertTrackingLeg(
				packed,
				worldDirection(packed, dirOut, angles, stab),
				stab,
			),
		);
		const noStab = equirectUV(
			invertTrackingLeg(
				packed,
				worldDirection(packed, dirOut, angles, null),
				null,
			),
		);
		expect(Math.abs(longitudeDelta(withStab.x, noStab.x))).toBeLessThan(1e-9);
		expect(Math.abs(withStab.y - noStab.y)).toBeLessThan(1e-9);
	});

	it("round-trips tracking points back onto the display projection", () => {
		const projection: PanoramaTrackingProjection = {
			mode: "little-planet",
			fov: 60,
			distortion: 0.5,
			aspect: 16 / 9,
			pan: 30,
			tilt: 10,
			roll: 15,
			sourceModel: "double-sphere",
		};
		const point = { x: 0.5, y: 0.4 };
		const tracking = displayPointToTrackingPoint(point, projection);
		assert(tracking);
		const restored = trackingPointToDisplayPoint(tracking, projection);
		assert(restored);
		expect(Math.abs(restored.x - point.x)).toBeLessThan(1e-6);
		expect(Math.abs(restored.y - point.y)).toBeLessThan(1e-6);
	});
});

describe("AVM bowl tracking geometry", () => {
	const bowl: PanoramaTrackingProjection = {
		mode: "avm",
		fov: 100,
		distortion: 0,
		aspect: 16 / 9,
		avmDistance: 4,
		tilt: 30,
	};

	it("samples the real ground hit from the common source center", () => {
		const center = displayPointToTrackingPoint({ x: 0.5, y: 0.5 }, bowl);
		assert(center);
		const groundZ = -4 + 2.5 / Math.tan(Math.PI / 6);
		expect(center.x).toBeCloseTo(0.5, 9);
		expect(center.y).toBeCloseTo(0.5 + Math.atan2(1.5, groundZ) / Math.PI, 9);
		const near = displayPointToTrackingPoint(
			{ x: 0.5, y: 0.5 },
			{ ...bowl, avmDistance: 1 },
		);
		const far = displayPointToTrackingPoint(
			{ x: 0.5, y: 0.5 },
			{ ...bowl, avmDistance: 8 },
		);
		assert(near && far);
		expect(near.x).toBeCloseTo(0.5, 9);
		expect(Math.min(far.x, 1 - far.x)).toBeLessThan(1e-9);
		expect(
			displayPointToTrackingPoint(
				{ x: 0.5, y: 0.5 },
				{ ...bowl, avmDistance: undefined, tilt: undefined },
			),
		).toEqual(center);
	});

	it("round-trips distance and pose without rotating sampled source rays a second time", () => {
		for (const avmDistance of [1, 4, 8]) {
			for (const sourceModel of [
				"equirectangular",
				"equidistant",
				"mei",
				"double-sphere",
			] as const) {
				for (const pan of [-35, 0, 65]) {
					const projection = {
						...bowl,
						avmDistance,
						pan,
						roll: 12,
						sourceModel,
					};
					for (const point of [
						{ x: 0.5, y: 0.5 },
						{ x: 0.2, y: 0.8 },
						{ x: 0.8, y: 0.4 },
					]) {
						const tracking = displayPointToTrackingPoint(point, projection);
						assert(tracking);
						const restored = trackingPointToDisplayPoint(tracking, projection);
						assert(restored);
						expect(restored.x).toBeCloseTo(point.x, 7);
						expect(restored.y).toBeCloseTo(point.y, 7);
					}
				}
			}
		}
	});

	it("matches actual adapter world geometry and centers its source target", () => {
		// Ground P=(1,0,0): source=(1,1.5,0), virtual=(1,2.5,4*panDirection).
		const yaw = (-Math.atan2(1, 4) * 180) / Math.PI;
		const tilt = (Math.atan2(2.5, Math.hypot(1, 4)) * 180) / Math.PI;
		for (const sourceModel of [
			"equirectangular",
			"equidistant",
			"mei",
			"double-sphere",
		] as const) {
			const pan = yaw;
			const projection = { ...bowl, sourceModel, pan, tilt };
			const target = displayPointToTrackingPoint(
				{ x: 0.5, y: 0.5 },
				projection,
			);
			assert(target);
			expect(target.x).toBeCloseTo(
				sourceModel === "equirectangular" ? 0.75 : 0.25,
				9,
			);
			expect(target.y).toBeCloseTo(0.5 + Math.atan2(1.5, 1) / Math.PI, 9);
			const centeredAngles = trackingPointToPanoramaAngles(target, projection);
			assert(centeredAngles);
			const restored = trackingPointToDisplayPoint(target, {
				...projection,
				...centeredAngles,
			});
			assert(restored);
			expect(restored.x).toBeCloseTo(0.5, 8);
			expect(restored.y).toBeCloseTo(0.5, 8);
		}
		expect(trackingPointToPanoramaAngles({ x: 0.5, y: 0 }, bowl)).toBeNull();
	});

	it("rejects missing bowl intersections and invalid distance instead of old perspective geometry", () => {
		expect(
			displayPointToTrackingPoint({ x: 0.5, y: 0.5 }, { ...bowl, tilt: -90 }),
		).toBeNull();
		expect(trackingPointToDisplayPoint({ x: 0.5, y: 0 }, bowl)).toBeNull();
		for (const avmDistance of [0, 8.1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const invalid = { ...bowl, avmDistance };
			expect(
				displayPointToTrackingPoint({ x: 0.5, y: 0.5 }, invalid),
			).toBeNull();
			expect(
				trackingPointToDisplayPoint({ x: 0.5, y: 0.6 }, invalid),
			).toBeNull();
		}
	});
});
