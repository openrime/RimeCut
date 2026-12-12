import { PANORAMA_DIRECT_SHADER_ID } from "./panorama-direct-shader";

/**
 * Structural seam for a Direct stitch pass as it reaches consumers: the
 * compositor path carries the calibration storage as
 * `bindings.calibration.data` (`EffectPass` shape, see
 * `worker-panorama-runtime.ts`), the provider path as `packedCalibration`
 * (`PanoramaStitchPass` shape). The pose extraction accepts either.
 */
export interface DirectTrackingPosePass {
	readonly shader: string;
	readonly packedParams?: readonly number[];
	readonly packedCalibration?: readonly number[];
	readonly bindings?: {
		readonly calibration?: { readonly data?: readonly number[] };
	};
	readonly captureOnly?: boolean;
}

/** Per-frame stabilization quaternion `[w, x, y, z]`; `null` when disabled. */
export type DirectTrackingQuat = readonly [number, number, number, number];

/**
 * Pose of one rendered panorama frame: the shared calibration storage plus
 * the stabilization quaternion of its `sharedPacking`. The packed uniform
 * of the view leg is intentionally not needed — both pose conversions below
 * are independent of the view angles (see `buildTrackingPoseChain`).
 */
export interface DirectTrackingPose {
	readonly packedCalibration: readonly number[];
	readonly stabilizationQuaternion: DirectTrackingQuat | null;
}

/**
 * Direction-space conversion between the stabilized and raw (unstabilized)
 * sampling worlds of one frame, mirroring the WGSL
 * `world_direction_with_stab` legs:
 *
 *     stabilized:   w_s = post_s · R(q*) · mid_s · X
 *     unstabilized: w_u = post_u · mid_u · X      (same X = V · pre · d)
 *
 * Eliminating `X` — valid for every view mode and angle, since the view
 * rotation `V` and `pre` are shared by both legs — yields
 *
 *     forcedToRaw:        w_u = post_u · mid_u · mid_s⁻¹ · R(q) · post_s⁻¹ · w_s
 *     rawToForced:        w_s = post_s · R(q*) · mid_s · mid_u⁻¹ · post_u⁻¹ · w_u
 *
 * Every factor is orthogonal, so the inverse chain is the transpose. When
 * the frame carries no quaternion the rendered leg already used the
 * unstabilized slots (`select(mid/post, has_stab)`), making both chains
 * identity.
 */
export interface DirectTrackingPoseChain {
	readonly forcedToRaw: readonly number[];
	readonly rawToForced: readonly number[];
}

// Calibration storage offsets (packDirectCalibration layout, 102 f32):
// 56 preView, 65 midStabilized, 74 postStabilized, 83 midUnstabilized,
// 92 postUnstabilized, 101 panDirection.
const OFFSET_PRE_VIEW = 56;
const OFFSET_MID_STABILIZED = 65;
const OFFSET_POST_STABILIZED = 74;
const OFFSET_MID_UNSTABILIZED = 83;
const OFFSET_POST_UNSTABILIZED = 92;
const OFFSET_PAN_DIRECTION = 101;

const IDENTITY_MAT3: readonly number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/**
 * `rotate_yaw_pitch_roll` with zero tilt/roll and yaw `π` — the constant
 * offset the shader adds when `panDirection < 0` (double-sphere sources),
 * including on the forced-ERP tracking leg whose pan parameter is zero.
 */
const YAW_PI: readonly number[] = [-1, 0, 0, 0, 1, 0, 0, 0, -1];
/** Row-major 3×3 product `a · b`. */
function multiplyMat3(a: readonly number[], b: readonly number[]): number[] {
	const out = new Array<number>(9);
	for (let column = 0; column < 3; column++) {
		for (let row = 0; row < 3; row++) {
			out[row * 3 + column] =
				a[row * 3] * b[column] +
				a[row * 3 + 1] * b[3 + column] +
				a[row * 3 + 2] * b[6 + column];
		}
	}
	return out;
}

/** WGSL `read_mat3`: columns from consecutive triplets, row-major result. */
function readMat3(packed: readonly number[], offset: number): number[] {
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
/** Row-major transpose. */

function transposeMat3(m: readonly number[]): number[] {
	return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

/** Row-major rotation matrix of a unit quaternion `(w, x, y, z)`. */
function quaternionToMat3([w, x, y, z]: readonly number[]): number[] {
	return [
		1 - 2 * (y * y + z * z),
		2 * (x * y - w * z),
		2 * (x * z + w * y),
		2 * (x * y + w * z),
		1 - 2 * (x * x + z * z),
		2 * (y * z - w * x),
		2 * (x * z - w * y),
		2 * (y * z + w * x),
		1 - 2 * (x * x + y * y),
	];
}

/**
 * Extracts the frame pose from one element's Direct stitch passes.
 *
 * The main (non-`captureOnly`) pass provides the packed uniform; the
 * stabilization quaternion lives at `params[8..11]` behind the `has stab`
 * flag at `params[6]` (`packDirectParams` layout — both legs of a frame
 * share `sharedPacking`, so either pass carries the same quaternion). The
 * rolling-shutter tail appended after the quaternion does not reach the
 * direction chain and is ignored.
 *
 * Returns `null` when no main Direct pass with calibration storage exists.
 */
export function extractPanoramaPose(
	passes: readonly DirectTrackingPosePass[],
): DirectTrackingPose | null {
	let calibration: readonly number[] | null = null;
	let mainParams: readonly number[] | null = null;
	for (const pass of passes) {
		if (pass.shader !== PANORAMA_DIRECT_SHADER_ID) continue;
		const passCalibration =
			pass.packedCalibration ?? pass.bindings?.calibration?.data;
		if (passCalibration) calibration = passCalibration;
		if (pass.captureOnly) continue;
		if (!mainParams && pass.packedParams) mainParams = pass.packedParams;
	}
	if (!calibration || !mainParams) return null;
	if (mainParams[6] !== 1) {
		return { packedCalibration: calibration, stabilizationQuaternion: null };
	}
	const w = mainParams[8];
	const x = mainParams[9];
	const y = mainParams[10];
	const z = mainParams[11];
	const length = Math.hypot(w, x, y, z);
	if (!Number.isFinite(length) || length <= 1e-9) {
		return { packedCalibration: calibration, stabilizationQuaternion: null };
	}
	return {
		packedCalibration: calibration,
		stabilizationQuaternion: [w / length, x / length, y / length, z / length],
	};
}

/**
 * Builds the direction-space pose chain (see `DirectTrackingPoseChain`).
 * Golden-tested against the verbatim WGSL leg algebra for every calibration
 * kind, view mode and view angle.
 */
export function buildTrackingPoseChain(
	pose: DirectTrackingPose,
): DirectTrackingPoseChain {
	const quaternion = pose.stabilizationQuaternion;
	if (!quaternion) {
		return {
			forcedToRaw: IDENTITY_MAT3,
			rawToForced: IDENTITY_MAT3,
		};
	}
	const calibration = pose.packedCalibration;
	const midStabilized = readMat3(calibration, OFFSET_MID_STABILIZED);
	const postStabilized = readMat3(calibration, OFFSET_POST_STABILIZED);
	const midUnstabilized = readMat3(calibration, OFFSET_MID_UNSTABILIZED);
	const postUnstabilized = readMat3(calibration, OFFSET_POST_UNSTABILIZED);
	const forcedToRaw = multiplyMat3(
		postUnstabilized,
		multiplyMat3(
			midUnstabilized,
			multiplyMat3(
				transposeMat3(midStabilized),
				multiplyMat3(
					quaternionToMat3(quaternion),
					transposeMat3(postStabilized),
				),
			),
		),
	);
	return {
		forcedToRaw,
		rawToForced: transposeMat3(forcedToRaw),
	};
}

/** WGSL `project_output` ERP case: UV → unit world direction. */
export function equirectUvToDirection(uv: {
	readonly x: number;
	readonly y: number;
}): { readonly x: number; readonly y: number; readonly z: number } {
	const lon = (uv.x - 0.5) * 2 * Math.PI;
	const lat = (uv.y - 0.5) * Math.PI;
	const cosLat = Math.cos(lat);
	return {
		x: Math.sin(lon) * cosLat,
		y: Math.sin(lat),
		z: Math.cos(lon) * cosLat,
	};
}

/** WGSL `equirect_uv`: unit world direction → UV. */
export function directionToEquirectUv(dir: {
	readonly x: number;
	readonly y: number;
	readonly z: number;
}): { readonly x: number; readonly y: number } {
	const lon = Math.atan2(dir.x, dir.z);
	const lat = Math.asin(Math.max(-1, Math.min(1, dir.y)));
	return {
		x: (((lon / (2 * Math.PI) + 0.5) % 1) + 1) % 1,
		y: 0.5 + lat / Math.PI,
	};
}

function applyMat3ToVec(
	m: readonly number[],
	v: { readonly x: number; readonly y: number; readonly z: number },
): { readonly x: number; readonly y: number; readonly z: number } {
	return {
		x: m[0] * v.x + m[1] * v.y + m[2] * v.z,
		y: m[3] * v.x + m[4] * v.y + m[5] * v.z,
		z: m[6] * v.x + m[7] * v.y + m[8] * v.z,
	};
}

/**
 * Maps one equirect UV through a direction-space pose-chain matrix (e.g.
 * `forcedToRaw`). Only meaningful when the UV addresses the same space the
 * matrix maps from — for frame-to-frame UV conversion between the
 * stabilized and raw forced-ERP views use `trackingUvToRawUv` instead,
 * which sandwiches the pose between the full leg transforms.
 */
export function applyPoseChainToUv(
	uv: { readonly x: number; readonly y: number },
	matrix: readonly number[],
): { readonly x: number; readonly y: number } {
	return directionToEquirectUv(
		applyMat3ToVec(matrix, equirectUvToDirection(uv)),
	);
}

/**
 * Forced-ERP leg change of one frame: maps the output direction of the
 * stabilized forced-ERP tracking leg to the output direction that samples
 * the same content in the raw (unstabilized) forced-ERP view:
 *
 *     M = preᵀ · V_tᵀ · mid_uᵀ · post_uᵀ · post_s · R(q*) · mid_s · V_t · pre
 *
 * where `V_t = ry(π)` for `panDirection < 0` (constant shader offset on the
 * zero-angle forced leg) and identity otherwise. Orthogonal, so the inverse
 * is the transpose. Identity when the frame carries no quaternion (the
 * tracking leg already rendered through the unstabilized slots).
 */
function buildForcedLegChange(pose: DirectTrackingPose): number[] {
	const quaternion = pose.stabilizationQuaternion;
	if (!quaternion) return [...IDENTITY_MAT3];
	const calibration = pose.packedCalibration;
	const pre = readMat3(calibration, OFFSET_PRE_VIEW);
	const midStabilized = readMat3(calibration, OFFSET_MID_STABILIZED);
	const postStabilized = readMat3(calibration, OFFSET_POST_STABILIZED);
	const midUnstabilized = readMat3(calibration, OFFSET_MID_UNSTABILIZED);
	const postUnstabilized = readMat3(calibration, OFFSET_POST_UNSTABILIZED);
	const view = calibration[OFFSET_PAN_DIRECTION] < 0 ? YAW_PI : IDENTITY_MAT3;
	const conjugate = quaternionToMat3([
		quaternion[0],
		-quaternion[1],
		-quaternion[2],
		-quaternion[3],
	]);
	const stabIntoRaw = multiplyMat3(
		transposeMat3(midUnstabilized),
		multiplyMat3(
			transposeMat3(postUnstabilized),
			multiplyMat3(postStabilized, multiplyMat3(conjugate, midStabilized)),
		),
	);
	return multiplyMat3(
		transposeMat3(pre),
		multiplyMat3(
			transposeMat3(view),
			multiplyMat3(stabIntoRaw, multiplyMat3(view, pre)),
		),
	);
}

/**
 * Converts a point of the stabilized forced-ERP tracking frame to the raw
 * (unstabilized) forced-ERP frame of the same render — the same content,
 * re-indexed as if stabilization were disabled on the tracking leg. Use
 * this to normalize per-frame tracking outputs into the stabilization-free
 * storage space. Identity when the frame has no quaternion.
 */
export function trackingUvToRawUv(
	uv: { readonly x: number; readonly y: number },
	pose: DirectTrackingPose,
): { readonly x: number; readonly y: number } {
	if (!pose.stabilizationQuaternion) return { x: uv.x, y: uv.y };
	return applyPoseChainToUv(uv, buildForcedLegChange(pose));
}

/**
 * Inverse of `trackingUvToRawUv`: re-projects a raw forced-ERP point onto
 * the stabilized tracking frame of the given frame pose. Identity when the
 * frame has no quaternion.
 */
export function rawUvToTrackingUv(
	uv: { readonly x: number; readonly y: number },
	pose: DirectTrackingPose,
): { readonly x: number; readonly y: number } {
	if (!pose.stabilizationQuaternion) return { x: uv.x, y: uv.y };
	return applyPoseChainToUv(uv, transposeMat3(buildForcedLegChange(pose)));
}
