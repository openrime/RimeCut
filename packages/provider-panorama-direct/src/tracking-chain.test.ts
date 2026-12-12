import { describe, expect, it } from "bun:test";
import type { PanoramaCalibrationInput } from "@rimecut/panorama-contract";
import { directPanoramaStitchProvider } from "./adapter";
import { PANORAMA_DIRECT_SHADER_ID } from "./panorama-direct-shader";
import {
	applyPoseChainToUv,
	buildTrackingPoseChain,
	equirectUvToDirection,
	extractPanoramaPose,
	rawUvToTrackingUv,
	trackingUvToRawUv,
	type DirectTrackingQuat,
} from "./tracking-chain";

type Vec3 = { x: number; y: number; z: number };
type Mat3 = readonly number[];

const DEG_TO_RAD = Math.PI / 180;

/**
 * WGSL `read_mat3`: columns from consecutive triplets, returned as a
 * row-major TS matrix (same convention as the app golden test).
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

/** WGSL `quat_rotate(v, q)`: scalar part `s`, vector part `(qx, qy, qz)`. */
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

/** WGSL `rotate_yaw_pitch_roll`: `ry * rx * rz * dir`, angles in radians. */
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
 * WGSL `world_direction_with_stab` verbatim: the stabilized and
 * unstabilized legs read the same storage slots (pre@56, mid/post by the
 * `has_stab` select at 65/83 and 74/92, panDirection@101). Returns the
 * raw-world sampling direction of one output ray — through the stabilized
 * slots when `stabQuat` is set, the unstabilized slots otherwise.
 */
function worldDirection(
	packed: readonly number[],
	dirOut: Vec3,
	angles: { pan: number; tilt: number; roll: number },
	stabQuat: DirectTrackingQuat | null,
): Vec3 {
	const hasStab = stabQuat !== null;
	const panDir = packed[101];
	let dir = matTimesVec(readMat3(packed, 56), dirOut);
	dir = rotateYawPitchRoll(
		dir,
		angles.pan * DEG_TO_RAD * panDir + (panDir < 0 ? Math.PI : 0),
		angles.tilt * DEG_TO_RAD,
		angles.roll * DEG_TO_RAD,
	);
	dir = matTimesVec(readMat3(packed, hasStab ? 65 : 83), dir);
	if (hasStab) {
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

const rawStab: readonly number[] = [0.9, 0.2, -0.15, 0.35];
const stabLength = Math.hypot(rawStab[0], rawStab[1], rawStab[2], rawStab[3]);
const stab: DirectTrackingQuat = [
	rawStab[0] / stabLength,
	rawStab[1] / stabLength,
	rawStab[2] / stabLength,
	rawStab[3] / stabLength,
];

describe("golden: tracking pose chain vs packed Direct WGSL chain", () => {
	const cases: ReadonlyArray<{
		kind: string;
		input: PanoramaCalibrationInput;
	}> = [
		{ kind: "equirectangular", input: {} },
		{ kind: "equidistant", input: { sourceDevice: "dji" } },
		{ kind: "mei", input: meiInput },
		{ kind: "double-sphere", input: doubleSphereInput },
	];
	const angleSets = [
		{ pan: 30, tilt: 10, roll: 15 },
		{ pan: -40, tilt: 0, roll: 0 },
		{ pan: 0, tilt: 25, roll: -20 },
		{ pan: 137, tilt: -33, roll: 71 },
	];
	const erpPoints = [
		{ x: 0.5, y: 0.4 },
		{ x: 0.42, y: 0.55 },
		{ x: 0.63, y: 0.35 },
	];

	for (const { kind, input } of cases) {
		it(`maps stabilized-leg sampling directions to unstabilized ones for ${kind} sources`, () => {
			const packed =
				directPanoramaStitchProvider.createCalibration(input).packed;
			const chain = buildTrackingPoseChain({
				packedCalibration: packed,
				stabilizationQuaternion: stab,
			});
			for (const angles of angleSets) {
				for (const point of erpPoints) {
					const dirOut = equirectUvToDirection(point);
					const stabilized = worldDirection(packed, dirOut, angles, stab);
					const unstabilized = worldDirection(packed, dirOut, angles, null);
					const expected = equirectUV(unstabilized);
					const actual = applyPoseChainToUv(
						equirectUV(stabilized),
						chain.forcedToRaw,
					);
					expect(Math.abs(longitudeDelta(actual.x, expected.x))).toBeLessThan(
						1e-9,
					);
					expect(Math.abs(actual.y - expected.y)).toBeLessThan(1e-9);
				}
			}
		});

		it(`re-indexes forced-ERP tracking points into the raw frame for ${kind} sources`, () => {
			const packed =
				directPanoramaStitchProvider.createCalibration(input).packed;
			const pose = {
				packedCalibration: packed,
				stabilizationQuaternion: stab,
			};
			for (const point of erpPoints) {
				// Content shown at `point` of the stabilized forced-ERP leg:
				// its raw-world sampling direction, straight from the shader.
				const stabilizedSample = worldDirection(
					packed,
					equirectUvToDirection(point),
					{ pan: 0, tilt: 0, roll: 0 },
					stab,
				);
				// The same raw-world content in the raw forced-ERP frame.
				const rawPoint = trackingUvToRawUv(point, pose);
				const rawSample = worldDirection(
					packed,
					equirectUvToDirection(rawPoint),
					{ pan: 0, tilt: 0, roll: 0 },
					null,
				);
				const expected = equirectUV(stabilizedSample);
				expect(
					Math.abs(longitudeDelta(equirectUV(rawSample).x, expected.x)),
				).toBeLessThan(1e-9);
				expect(Math.abs(equirectUV(rawSample).y - expected.y)).toBeLessThan(
					1e-9,
				);
				// And back.
				const restored = rawUvToTrackingUv(rawPoint, pose);
				expect(Math.abs(longitudeDelta(restored.x, point.x))).toBeLessThan(
					1e-9,
				);
				expect(Math.abs(restored.y - point.y)).toBeLessThan(1e-9);
			}
		});
	}

	it("keeps both chains identity when the frame has no quaternion", () => {
		const packed = directPanoramaStitchProvider.createCalibration({
			sourceDevice: "dji",
		}).packed;
		const pose = { packedCalibration: packed, stabilizationQuaternion: null };
		const chain = buildTrackingPoseChain(pose);
		const point = { x: 0.5, y: 0.4 };
		const mapped = applyPoseChainToUv(point, chain.forcedToRaw);
		expect(Math.abs(longitudeDelta(mapped.x, point.x))).toBeLessThan(1e-12);
		expect(Math.abs(mapped.y - point.y)).toBeLessThan(1e-12);
		const rawPoint = trackingUvToRawUv(point, pose);
		expect(rawPoint).toEqual(point);
	});

	it("round-trips the direction chain through its transpose", () => {
		const packed =
			directPanoramaStitchProvider.createCalibration(doubleSphereInput).packed;
		const chain = buildTrackingPoseChain({
			packedCalibration: packed,
			stabilizationQuaternion: stab,
		});
		const point = { x: 0.5, y: 0.4 };
		const raw = applyPoseChainToUv(point, chain.forcedToRaw);
		const restored = applyPoseChainToUv(raw, chain.rawToForced);
		expect(Math.abs(longitudeDelta(restored.x, point.x))).toBeLessThan(1e-9);
		expect(Math.abs(restored.y - point.y)).toBeLessThan(1e-9);
	});

	it("extracts the pose from compositor-shaped passes", () => {
		const packed = directPanoramaStitchProvider.createCalibration({
			sourceDevice: "dji",
		}).packed;
		const paramsWithStab = new Array<number>(16).fill(0);
		paramsWithStab[6] = 1;
		paramsWithStab[8] = stab[0];
		paramsWithStab[9] = stab[1];
		paramsWithStab[10] = stab[2];
		paramsWithStab[11] = stab[3];
		const paramsWithoutStab = new Array<number>(16).fill(0);
		paramsWithoutStab[6] = 0;

		// Compositor shape: calibration as bindings.calibration.data, main
		// pass after a captureOnly sibling carrying the same quaternion.
		const compositorPasses = [
			{
				shader: PANORAMA_DIRECT_SHADER_ID,
				packedParams: paramsWithStab,
				captureOnly: true,
				bindings: { calibration: { data: packed } },
			},
			{
				shader: PANORAMA_DIRECT_SHADER_ID,
				packedParams: paramsWithStab,
				bindings: { calibration: { data: packed } },
			},
		];
		const pose = extractPanoramaPose(compositorPasses);
		expect(pose).not.toBeNull();
		expect(pose!.stabilizationQuaternion).not.toBeNull();
		for (let i = 0; i < 4; i++) {
			expect(pose!.stabilizationQuaternion![i]).toBeCloseTo(stab[i], 12);
		}
		expect(pose!.packedCalibration).toBe(packed);

		// Provider shape: calibration as packedCalibration, no stab flag.
		const providerPasses = [
			{
				shader: PANORAMA_DIRECT_SHADER_ID,
				packedParams: paramsWithoutStab,
				packedCalibration: packed,
			},
		];
		const noStabPose = extractPanoramaPose(providerPasses);
		expect(noStabPose).not.toBeNull();
		expect(noStabPose!.stabilizationQuaternion).toBeNull();

		// Only captureOnly passes → no main pass → no pose.
		const captureOnlyPasses = [
			{
				shader: PANORAMA_DIRECT_SHADER_ID,
				packedParams: paramsWithStab,
				captureOnly: true,
				packedCalibration: packed,
			},
		];
		expect(extractPanoramaPose(captureOnlyPasses)).toBeNull();

		// Degenerate quaternion → treated as no stabilization.
		const degenerate = new Array<number>(16).fill(0);
		degenerate[6] = 1;
		const degeneratePose = extractPanoramaPose([
			{
				shader: PANORAMA_DIRECT_SHADER_ID,
				packedParams: degenerate,
				packedCalibration: packed,
			},
		]);
		expect(degeneratePose!.stabilizationQuaternion).toBeNull();
	});
});
