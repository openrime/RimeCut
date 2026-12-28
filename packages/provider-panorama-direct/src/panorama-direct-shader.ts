import { ROTATED_SEAM_ENABLED } from "./rotated-seam-build";
import type { sphereCameraMetrics } from "rimecut-wasm";
import type {
	DualLensCalibration,
	PerLensCalibration,
} from "@rimecut/media-telemetry";
import {
	getPanoramaViewAdapter,
	type DualFisheyeCalibration,
} from "@rimecut/panorama-contract";

let seamNormal: ((packed: Float64Array) => Float64Array | number[]) | undefined;
const seamCache = new WeakMap<readonly number[], readonly number[]>();
// Some render entrances repack identical calibration into a new array per frame.
// Bound the value cache while retaining optical-axis results across those arrays.
const seamByMatrices = new Map<string, readonly number[]>();
const NO_ROTATED_SEAM = [0, 0, 0] as const;
/**
 * A stitcher can opt in per call without changing the default for other passes.
 * Cache by final matrix values, including in-place online calibration updates.
 */
export function getOpticalSeamNormal(
	packed?: readonly number[],
	optIn = false,
): readonly number[] {
	if (!packed || (!optIn && !ROTATED_SEAM_ENABLED)) return NO_ROTATED_SEAM;
	if (!seamNormal)
		throw new Error(
			"Optical seam geometry is not initialized; rebuild and initialize core WASM.",
		);
	// A new calibration object is normally published on update. Compare the small
	// matrix signature too, so mutable callers cannot reuse stale geometry.
	const signature = [packed.length, packed[0], ...packed.slice(38, 56)];
	const cached = seamCache.get(packed);
	if (cached && signature.every((v, i) => Object.is(v, cached[i + 3])))
		return cached.slice(0, 3);
	const key = signature.join(",");
	let normal = seamByMatrices.get(key);
	if (!normal) {
		const resolved = Array.from(seamNormal(new Float64Array(packed)));
		normal = resolved.length === 3 ? resolved : NO_ROTATED_SEAM;
		if (seamByMatrices.size >= 128) {
			const oldest = seamByMatrices.keys().next().value;
			if (oldest !== undefined) seamByMatrices.delete(oldest);
		}
		seamByMatrices.set(key, normal);
	}
	seamCache.set(packed, [...normal, ...signature]);
	return normal;
}

let cameraMetrics: typeof sphereCameraMetrics | undefined;
let cameraGeometryReady: Promise<void> | undefined;
/** Load the Rust geometry after host/worker bootstrap, never at worker entry evaluation. */
export function initializePanoramaCameraGeometry(): Promise<void> {
	cameraGeometryReady ??= import("rimecut-wasm")
		.then((wasm) => {
			if (typeof wasm.sphereCameraMetrics !== "function")
				throw new Error(
					"Core WASM lacks the H/e camera API; rebuild the core bindings.",
				);
			cameraMetrics = wasm.sphereCameraMetrics;
			if (
				ROTATED_SEAM_ENABLED &&
				typeof wasm.panoramaOpticalSeamNormal !== "function"
			)
				throw new Error(
					"Core WASM lacks panoramaOpticalSeamNormal; rebuild the core bindings.",
				);
			seamNormal = wasm.panoramaOpticalSeamNormal;
		})
		.catch((error) => {
			cameraGeometryReady = undefined;
			throw error;
		});
	return cameraGeometryReady;
}
/**
 * Direct's structural view of the scene descriptor — mirrors
 * plugin-panorama's `PanoramaDescriptor` shape. The framework passes a
 * plain object matching this interface; keeping the type local avoids a
 * cross-package boundary back into the framework.
 */
export interface PanoramaDescriptor {
	readonly mode: "little-planet" | "erp" | "avm";
	readonly fov: number;
	readonly distortion: number;
	readonly pan: number;
	readonly tilt: number;
	readonly roll: number;
	readonly avmDistance?: number;
}

export const PANORAMA_DIRECT_SHADER_ID = "panorama-direct";

const DEG_TO_RAD = Math.PI / 180;
const IDENTITY_QUAT: Quaternion = [1, 0, 0, 0];

type Quaternion = readonly [number, number, number, number];
type Mat3 = [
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

const IDENTITY_MAT3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const FLIP_X: Mat3 = [-1, 0, 0, 0, 1, 0, 0, 0, 1];
const REAR_FLIP: Mat3 = [-1, 0, 0, 0, 1, 0, 0, 0, -1];
const R4: Mat3 = [-1, 0, 0, 0, 0, 1, 0, 1, 0];
const RX_POS_90: Mat3 = [1, 0, 0, 0, 0, -1, 0, 1, 0];
const RX_NEG_90: Mat3 = [1, 0, 0, 0, 0, 1, 0, -1, 0];

const DIRECT_MODE_TO_INT: Record<PanoramaDescriptor["mode"], number> = {
	"little-planet": 0,
	erp: 4,
	avm: 5,
};

/**
 * Static calibration consumed by the unified projection shader.
 *
 * CPU work is O(1): scalar normalization, quaternion→matrix conversion, and
 * a handful of 3×3 matrix multiplies when the asset is prepared. No pixels,
 * images, meshes, optical flow, or per-frame geometry are processed here.
 */
export type DirectProjectionCalibration =
	| { model: "equirectangular" }
	| {
			model: "equidistant" | "mei";
			value: DualFisheyeCalibration;
			/** Source format controls whether absolute per-lens MEI extrinsics are authoritative. */
			sourceDevice?: string;
			/** Original pixel-space metadata, when available, preserves fx/fy and p1/p2. */
			source?: DualLensCalibration;
	  }
	| { model: "double-sphere"; value: DualLensCalibration };

function multiplyMat3(a: Mat3, b: Mat3): Mat3 {
	const out = new Array<number>(9);
	for (let column = 0; column < 3; column++) {
		for (let row = 0; row < 3; row++) {
			out[column * 3 + row] =
				a[row] * b[column * 3] +
				a[3 + row] * b[column * 3 + 1] +
				a[6 + row] * b[column * 3 + 2];
		}
	}
	return out as Mat3;
}

function quaternionToMat3([w, x, y, z]: Quaternion): Mat3 {
	return [
		1 - 2 * (y * y + z * z),
		2 * (x * y + w * z),
		2 * (x * z - w * y),
		2 * (x * y - w * z),
		1 - 2 * (x * x + z * z),
		2 * (y * z + w * x),
		2 * (x * z + w * y),
		2 * (y * z - w * x),
		1 - 2 * (x * x + y * y),
	];
}

function packPixelLens(lens: PerLensCalibration): number[] {
	const width = lens.calibWidth || 1;
	const height = lens.calibHeight || 1;
	const radial = Array.from(
		{ length: 5 },
		(_, i) => lens.radialDistortion[i] ?? 0,
	);
	return [
		lens.fx / width,
		lens.fy / height,
		lens.cx / width,
		lens.cy / height,
		lens.xi,
		lens.alpha ?? 0,
		...radial,
		0,
		0,
		0,
		0,
		lens.tangentialDistortion[0] ?? 0,
		lens.tangentialDistortion[1] ?? 0,
	];
}

function packNormalizedLens(lens: DualFisheyeCalibration["front"]): number[] {
	return [
		lens.focalNorm,
		lens.focalNorm,
		0.5 + lens.cx,
		0.5 + lens.cy,
		lens.xi,
		0,
		lens.k1,
		lens.k2,
		lens.k3,
		lens.k4,
		lens.k5,
		0,
		0,
		0,
		0,
		0,
		0,
	];
}

/** Storage layout: 102 f32 (header + 2×17 lens + 7 matrices + pan sign). */
export function packDirectCalibration(
	calibration: DirectProjectionCalibration,
): number[] {
	let lensModel = 0;
	let seamWidth = 0.07;
	let primaryCrop = 0;
	let secondaryCrop = 0;
	let primaryLens = new Array<number>(17).fill(0);
	let secondaryLens = new Array<number>(17).fill(0);
	let primaryCamera = IDENTITY_MAT3;
	let secondaryCamera = IDENTITY_MAT3;
	// Gesture math and rendering must agree on the basis; the shared adapter is
	// the single owner of `preView` / `panDirection` per projection kind.
	const viewAdapter = getPanoramaViewAdapter(calibration.model);
	const preView: readonly number[] = viewAdapter.preView;
	let midStabilized = IDENTITY_MAT3;
	let postStabilized = IDENTITY_MAT3;
	const midUnstabilized = IDENTITY_MAT3;
	let postUnstabilized = IDENTITY_MAT3;
	const panDirection = viewAdapter.panDirection;

	if (calibration.model === "equidistant" || calibration.model === "mei") {
		lensModel = calibration.model === "mei" ? 3 : 1;
		primaryLens = calibration.source
			? packPixelLens(calibration.source.primary)
			: packNormalizedLens(calibration.value.front);
		secondaryLens = calibration.source
			? packPixelLens(calibration.source.secondary)
			: packNormalizedLens(calibration.value.rear);
		primaryCrop = calibration.value.front.circleRadius * 0.5;
		secondaryCrop = calibration.value.rear.circleRadius * 0.5;
		// Equidistant/MEI metadata stores track-local intrinsics plus a
		// secondary-to-primary mounting residual. Track 0 is the canonical
		// primary texture; track 1 faces the opposite hemisphere.
		secondaryCamera = multiplyMat3(
			REAR_FLIP,
			quaternionToMat3(calibration.value.rearRotation),
		);
		postStabilized = multiplyMat3(RX_POS_90, multiplyMat3(FLIP_X, RX_NEG_90));
		postUnstabilized = postStabilized;
	} else if (calibration.model === "double-sphere") {
		lensModel = 2;
		primaryLens = packPixelLens(calibration.value.primary);
		secondaryLens = packPixelLens(calibration.value.secondary);
		if (
			!calibration.value.primaryWorldToCameraQ ||
			!calibration.value.secondaryWorldToCameraQ
		) {
			throw new Error("Double Sphere extrinsics are incomplete");
		}
		primaryCamera = quaternionToMat3(calibration.value.primaryWorldToCameraQ);
		secondaryCamera = quaternionToMat3(
			calibration.value.secondaryWorldToCameraQ,
		);
		midStabilized = FLIP_X;
		postStabilized = multiplyMat3(RX_POS_90, multiplyMat3(FLIP_X, RX_NEG_90));
		postUnstabilized = R4;
		seamWidth = 0.07;
	}

	// An online result may refine both lens poses independently of the packed
	// production basis. Keep the rest of the layout unchanged; only the two
	// camera matrices below carry the published projection rotations.
	const projection =
		calibration.model === "double-sphere"
			? calibration.value.projectionRotations
			: calibration.model === "mei" || calibration.model === "equidistant"
				? calibration.source?.projectionRotations
				: undefined;
	if (projection) {
		primaryCamera = quaternionToMat3(projection.primary);
		secondaryCamera = quaternionToMat3(projection.secondary);
	}

	return [
		lensModel,
		seamWidth,
		primaryCrop,
		secondaryCrop,
		...primaryLens,
		...secondaryLens,
		...primaryCamera,
		...secondaryCamera,
		...preView,
		...midStabilized,
		...postStabilized,
		...midUnstabilized,
		...postUnstabilized,
		panDirection,
	];
}

/**
 * Dense uniform layout consumed by `EffectUniforms.params` — always 20 f32
 * (5 vec4s), no conditional tail:
 *
 *   [0..4]  sphere plane scale (AVM angle in radians), distortion, pan, tilt, roll
 *   [5]     mode (DIRECT_MODE_TO_INT)
 *   [6]     has stabilization quaternion
 *   [7]     rolling-shutter sample axis (0 = vertical rows, 1 = horizontal)
 *   [8..11] stabilization quaternion [w, x, y, z]
 *   [12]    rolling-shutter quaternion table offset (calibration storage)
 *   [13]    reserved (0)
 *   [14]    rolling-shutter enabled
 *   [15]    rolling-shutter sample count
 *   [16]    AVM distance behind source centre in metres
 *   [17..19] Adaptive optical-axis seam normal; zero uses its original mask.
 *            Direct always keeps its own optical difference weights.
 */
export function packDirectParams(input: {
	desc: PanoramaDescriptor;
	stabQuat?: Quaternion;
	rsCorrections?: number[];
	rsAxis?: number;
	rsOffset?: number;
	calibration?: readonly number[];
}): number[] {
	const { mode, fov, distortion, pan, tilt, roll } = input.desc;
	const avmDistance = input.desc.avmDistance ?? 4;
	if (
		(mode !== "little-planet" && mode !== "erp" && mode !== "avm") ||
		![pan, tilt, roll].every(Number.isFinite) ||
		(mode === "avm" &&
			(!Number.isFinite(avmDistance) || avmDistance < 1 || avmDistance > 8)) ||
		(mode === "avm" && (!Number.isFinite(fov) || fov < 1 || fov > 180)) ||
		(mode === "little-planet" &&
			(!Number.isFinite(fov) ||
				fov < 1 ||
				fov > 359 ||
				!Number.isFinite(distortion) ||
				distortion < 0 ||
				distortion > 1))
	) {
		throw new Error(
			"Invalid panorama output camera: sphere HFOV 1..359 within distortion 0..1 domain; AVM FOV 1..180; angles finite.",
		);
	}
	let sphereScale = 0;
	if (mode === "little-planet") {
		const resolve = cameraMetrics;
		if (!resolve)
			throw new Error(
				"Panorama camera geometry is not initialized; activate the Direct provider before packing sphere parameters.",
			);
		sphereScale = resolve(fov, distortion, 1)[5];
	}
	const stab = input.stabQuat ?? IDENTITY_QUAT;
	const rsCount = Math.floor((input.rsCorrections?.length ?? 0) / 4);
	const packed = [
		mode === "little-planet" ? sphereScale : fov * DEG_TO_RAD,
		input.desc.distortion,
		input.desc.pan * DEG_TO_RAD,
		input.desc.tilt * DEG_TO_RAD,
		input.desc.roll * DEG_TO_RAD,
		DIRECT_MODE_TO_INT[input.desc.mode],
		input.stabQuat ? 1 : 0,
		input.rsAxis ?? 0,
		...stab,
		input.rsOffset ?? 0,
		0,
		rsCount > 0 ? 1 : 0,
		rsCount,
	];
	packed.push(avmDistance, ...getOpticalSeamNormal(input.calibration));
	return packed;
}

/**
 * Single source of truth for the fused (projection + stabilization +
 * rolling-shutter) `panorama-direct` uniform packing. Direct's own
 * rolling-shutter leg and every consumer of a fused Direct pass — Premium's
 * adaptive mesh pipeline included — MUST pack through this function so
 * debug-view framing (erp1 forced alignment, erp2 stabilized) and stitch-mode
 * parameter injection can never diverge between stitch providers.
 */
export function packDirectFusedProjectionParams(input: {
	desc: PanoramaDescriptor;
	stabQuat?: Quaternion;
	rollingShutter?: {
		corrections: readonly number[];
		axis?: number;
	};
	calibrationLength: number;
	calibration?: readonly number[];
}): number[] {
	return packDirectParams({
		desc: input.desc,
		stabQuat: input.stabQuat,
		rsCorrections: input.rollingShutter
			? [...input.rollingShutter.corrections]
			: undefined,
		rsAxis: input.rollingShutter?.axis,
		rsOffset: input.calibrationLength,
		calibration: input.calibration,
	});
}

const PANORAMA_CORE_WGSL = /* wgsl */ `
const PI: f32 = 3.141592653589793;

struct EffectUniforms {
    resolution: vec2f,
    time: f32,
    _pad: f32,
    params: array<vec4f, 10>,
}

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}

struct Lens {
    fx: f32,
    fy: f32,
    cx: f32,
    cy: f32,
    xi: f32,
    alpha: f32,
    k1: f32,
    k2: f32,
    k3: f32,
    k4: f32,
    k5: f32,
    k6: f32,
    k7: f32,
    k8: f32,
    k9: f32,
    p1: f32,
    p2: f32,
}

struct LensProjection {
    uv: vec2f,
    valid: bool,
    optical_z: f32,
}

@group(0) @binding(0) var primary_texture: texture_2d<f32>;
@group(0) @binding(1) var primary_sampler: sampler;
@group(1) @binding(0) var<uniform> u: EffectUniforms;
@group(1) @binding(1) var<storage, read> calibration: array<f32>;
@group(2) @binding(0) var secondary_texture: texture_2d<f32>;
@group(2) @binding(1) var secondary_sampler: sampler;

fn read_mat3(offset: u32) -> mat3x3f {
    return mat3x3f(
        vec3f(calibration[offset], calibration[offset+1u], calibration[offset+2u]),
        vec3f(calibration[offset+3u], calibration[offset+4u], calibration[offset+5u]),
        vec3f(calibration[offset+6u], calibration[offset+7u], calibration[offset+8u]),
    );
}

fn read_lens(offset: u32) -> Lens {
    return Lens(
        calibration[offset], calibration[offset+1u], calibration[offset+2u],
        calibration[offset+3u], calibration[offset+4u], calibration[offset+5u],
        calibration[offset+6u], calibration[offset+7u], calibration[offset+8u],
        calibration[offset+9u], calibration[offset+10u], calibration[offset+11u],
        calibration[offset+12u], calibration[offset+13u], calibration[offset+14u],
        calibration[offset+15u], calibration[offset+16u],
    );
}

fn quat_rotate(v: vec3f, q: vec4f) -> vec3f {
    let qv = vec3f(q.y, q.z, q.w);
    let t = 2.0 * cross(qv, v);
    return v + q.x*t + cross(qv, t);
}

fn rotate_yaw_pitch_roll(dir: vec3f, yaw: f32, pitch: f32, roll: f32) -> vec3f {
    let cy = cos(yaw); let sy = sin(yaw);
    let cp = cos(pitch); let sp = sin(pitch);
    let cr = cos(roll); let sr = sin(roll);
    let ry = mat3x3f(vec3f(cy, 0.0, sy), vec3f(0.0, 1.0, 0.0), vec3f(-sy, 0.0, cy));
    let rx = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, cp, -sp), vec3f(0.0, sp, cp));
    let rz = mat3x3f(vec3f(cr, -sr, 0.0), vec3f(sr, cr, 0.0), vec3f(0.0, 0.0, 1.0));
    return ry * rx * rz * dir;
}

fn project_output(uv: vec2f) -> vec3f {
    if (u.params[1].y == 4.0) {
        let lon = (uv.x - 0.5) * 2.0 * PI;
        let lat = (uv.y - 0.5) * PI;
        return vec3f(sin(lon) * cos(lat), sin(lat), cos(lon) * cos(lat));
    }
    let view_angle = u.params[0].x;
    let p = vec2f(2.0 * uv.x - 1.0, (2.0 * uv.y - 1.0) * u.resolution.y / u.resolution.x);
    if (u.params[1].y == 5.0) {
        // Keep the finite perspective frustum before mapping it onto the bowl.
        let effective_fov = min(view_angle, 150.0 * PI / 180.0)
            + max(view_angle - 150.0 * PI / 180.0, 0.0) * (2.0 / 3.0);
        return normalize(vec3f(p * tan(effective_fov * 0.5), 1.0));
    }
    // Sphere plane scale is precomputed once while packing camera parameters.
    let m = p * view_angle;
    let r2 = dot(m, m);
    let e = u.params[0].y;
    let lambda = (e + sqrt(1.0 + (1.0 - e * e) * r2)) / (1.0 + r2);
    return vec3f(lambda * m, lambda - e);
}

fn avm_surface_residual(eye: vec3f, ray: vec3f, t: f32) -> f32 {
    let point = eye + t * ray;
    let outside = max(length(point.xz) - 4.0, 0.0);
    return point.y + 0.08 * outside * outside;
}

fn avm_source_direction(ray: vec3f) -> vec3f {
    let eye = vec3f(0.0, -2.5, -u.params[4].x * calibration[101]);
    var upper = 1.0;
    for (var i = 0u; i < 12u; i++) {
        if (avm_surface_residual(eye, ray, upper) >= 0.0) { break; }
        upper *= 2.0;
    }
    if (avm_surface_residual(eye, ray, upper) < 0.0) { return vec3f(0.0); }
    var lower = 0.0;
    for (var i = 0u; i < 24u; i++) {
        let middle = (lower + upper) * 0.5;
        if (avm_surface_residual(eye, ray, middle) < 0.0) {
            lower = middle;
        } else {
            upper = middle;
        }
    }
    return normalize(eye + ray * ((lower + upper) * 0.5) - vec3f(0.0, -1.5, 0.0));
}

fn world_direction_with_stab(dir_out: vec3f, stab_q: vec4f) -> vec3f {
    let has_stab = u.params[1].z > 0.5;
    // Direct panorama basis: pan direction is part of the
    // yaw expression, and stabilization is conjugated by the same FLIP_X
    // basis on both sides of the quaternion.
    var dir = read_mat3(56u) * dir_out;
    dir = rotate_yaw_pitch_roll(
        dir,
        u.params[0].z * calibration[101]
            + select(0.0, PI, calibration[101] < 0.0),
        u.params[0].w,
        u.params[1].x,
    );
    if (u.params[1].y == 5.0) {
        dir = avm_source_direction(dir);
        if (dot(dir, dir) == 0.0) { return dir; }
    }
    dir = read_mat3(select(83u, 65u, has_stab)) * dir;
    if (has_stab) {
        dir = quat_rotate(dir, vec4f(stab_q.x, -stab_q.y, -stab_q.z, -stab_q.w));
    }
    return read_mat3(select(92u, 74u, has_stab)) * dir;
}


fn distort_lens(xy: vec2f, lens: Lens) -> vec2f {
    let r2 = dot(xy, xy);
    let r4 = r2*r2;
    let r6 = r4*r2;
    let r8 = r4*r4;
    let r10 = r8*r2;
    // packDirectCalibration always stores zero in k6-k9.
    let radial = 1.0+lens.k1*r2+lens.k2*r4+lens.k3*r6+lens.k4*r8+lens.k5*r10;
    if (u32(calibration[0]) == 6u) {
        // Omni-radtan-pro uses the two per-eye tails after the standard camera block.
        let offset = u32(lens.alpha);
        let a = lens.p2 + calibration[offset] * r2;
        let b = lens.p1 + calibration[offset + 1u] * r2;
        let prism = vec2f(calibration[offset + 2u], calibration[offset + 3u]) * r2
                  + vec2f(calibration[offset + 4u], calibration[offset + 5u]) * r4;
        return xy * radial + vec2f(a, b) * (vec2f(r2) + 2. * xy * xy)
               + vec2f(b, a) * (2. * xy.x * xy.y) + prism;
    }
    return vec2f(
        xy.x*radial+2.0*lens.p1*xy.x*xy.y+lens.p2*(r2+2.0*xy.x*xy.x),
        xy.y*radial+lens.p1*(r2+2.0*xy.y*xy.y)+2.0*lens.p2*xy.x*xy.y,
    );
}

fn project_fisheye(dir_camera: vec3f, lens: Lens, crop_radius: f32, mei: bool) -> LensProjection {
    let radial_xy = length(dir_camera.xy);
    var xy: vec2f;
    if (mei) {
        let denom = dir_camera.z+lens.xi*length(dir_camera);
        if (denom <= 0.0) { return LensProjection(vec2f(0.0), false, dir_camera.z); }
        xy = dir_camera.xy/denom;
    } else {
        let theta = acos(clamp(dir_camera.z, -1.0, 1.0));
        xy = select(vec2f(0.0), dir_camera.xy*(theta/radial_xy), radial_xy > 0.000001);
    }
    let distorted = distort_lens(xy, lens);
    let uv = vec2f(lens.cx+lens.fx*distorted.x, lens.cy+lens.fy*distorted.y);
    let in_bounds = all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0));
    let centered = uv-vec2f(lens.cx, lens.cy);
    let in_crop = crop_radius <= 0.0 || dot(centered, centered) <= crop_radius*crop_radius;
    return LensProjection(uv, in_bounds && in_crop, dir_camera.z);
}

fn project_double_sphere(dir_camera: vec3f, lens: Lens) -> LensProjection {
    let k = lens.xi+dir_camera.z;
    let d2 = sqrt(dir_camera.x*dir_camera.x+dir_camera.y*dir_camera.y+k*k);
    let denom = lens.alpha*d2+(1.0-lens.alpha)*k;
    if (denom <= 0.0) { return LensProjection(vec2f(0.0), false, dir_camera.z); }
    let uv = vec2f(
        lens.cx+lens.fx*(dir_camera.x/denom),
        lens.cy+lens.fy*(dir_camera.y/denom),
    );
    let valid = all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0));
    return LensProjection(uv, valid, dir_camera.z);
}

fn project_camera(dir_world: vec3f, primary: bool) -> LensProjection {
    let lens_model = u32(calibration[0]);
    let matrix_offset = select(47u, 38u, primary);
    let lens_offset = select(21u, 4u, primary);
    let crop = select(calibration[3], calibration[2], primary);
    let camera_dir = read_mat3(matrix_offset)*dir_world;
    let lens = read_lens(lens_offset);
    if (lens_model == 2u) { return project_double_sphere(camera_dir, lens); }
    return project_fisheye(camera_dir, lens, crop, lens_model == 3u || lens_model == 6u);
}

fn rs_position(source_uv: vec2f) -> f32 {
    let count = max(1u, u32(u.params[3].w));
    let coordinate = select(source_uv.y, source_uv.x, u.params[1].w > 0.5);
    return clamp(coordinate, 0.0, 1.0) * f32(count - 1u);
}

fn read_rs_quat(index: u32) -> vec4f {
    let base = u32(u.params[3].x) + index * 4u;
    return vec4f(
        calibration[base],
        calibration[base + 1u],
        calibration[base + 2u],
        calibration[base + 3u],
    );
}

fn sample_rs_quat(source_uv: vec2f) -> vec4f {
    let count = max(1u, u32(u.params[3].w));
    let position = rs_position(source_uv);
    let first = min(count - 1u, u32(floor(position)));
    let second = min(count - 1u, first + 1u);
    let amount = position - f32(first);
    let a = read_rs_quat(first);
    var b = read_rs_quat(second);
    if (dot(a, b) < 0.0) { b = -b; }
    return normalize(mix(a, b, amount));
}

fn project_camera_rs(dir_out: vec3f, dir_world: vec3f, primary: bool) -> LensProjection {
    // Without RS, consume the already stabilized world direction. When RS is
    // enabled, the sampled row correction is the full center-to-row correction
    // and must replace the center correction rather than multiply it twice.
    var projection = project_camera(dir_world, primary);
    if (u.params[3].z <= 0.5 || u32(calibration[0]) == 0u) {
        return projection;
    }

    // The source row is implicit in the projected UV. Two fixed-point steps
    // converge the row timestamp without allocating a corrected input frame.
    for (var iteration = 0u; iteration < 2u; iteration++) {
        let correction = sample_rs_quat(projection.uv);
        projection = project_camera(
            world_direction_with_stab(dir_out, correction),
            primary,
        );
    }
    return projection;
}

fn equirect_uv(dir: vec3f) -> vec2f {
    let lon = atan2(dir.x, dir.z);
    let lat = asin(clamp(dir.y, -1.0, 1.0));
    return vec2f(lon/(2.0*PI)+0.5, 0.5+lat/PI);
}
`;

export const PANORAMA_DIRECT_WGSL_SOURCE = /* wgsl */ `
${PANORAMA_CORE_WGSL}

fn sample_projected(texture: texture_2d<f32>, sam: sampler, projection: LensProjection) -> vec3f {
    return textureSampleLevel(texture, sam, projection.uv, 0.0).rgb;
}

// Public projection primitive: optional lens gains are composed before blending.
// Direct uses the uncorrected branch, preserving its original RGB/alpha behavior.
fn panorama_source_gain(color: vec3f, gain: vec3f, apply_gain: bool, offset: f32) -> vec3f {
    if (!apply_gain) { return color; }
    if (offset > 0.0) { return clamp((color + offset) * gain - offset, vec3f(0.0), vec3f(1.0)); }
    return clamp(color * gain, vec3f(0.0), vec3f(1.0));
}

fn panorama_direct_sample_impl(dir_out: vec3f, dir_world: vec3f, primary_gain: vec3f, secondary_gain: vec3f, apply_gain: bool, offset: f32) -> vec4f {
    if (dot(dir_world, dir_world) == 0.0) { return vec4f(0.0); }
    if (u32(calibration[0]) == 0u) {
        let uv = equirect_uv(dir_world);
        let color = textureSampleLevel(primary_texture, primary_sampler, vec2f(fract(uv.x), uv.y), 0.0);
        return vec4f(panorama_source_gain(color.rgb, primary_gain, apply_gain, offset), color.a);
    }

    let primary = project_camera_rs(dir_out, dir_world, true);
    let secondary = project_camera_rs(dir_out, dir_world, false);
    var color: vec3f;
    if (primary.valid && secondary.valid) {
        // Preserve main's optical difference, including each lens's RS projection.
        let seam_distance = primary.optical_z-secondary.optical_z;
        let primary_weight = smoothstep(
            -calibration[1],
            calibration[1],
            seam_distance,
        );
        let a = panorama_source_gain(sample_projected(primary_texture, primary_sampler, primary), primary_gain, apply_gain, offset);
        let b = panorama_source_gain(sample_projected(secondary_texture, secondary_sampler, secondary), secondary_gain, apply_gain, offset);
        color = mix(b, a, primary_weight);
    } else if (primary.valid) {
        color = panorama_source_gain(sample_projected(primary_texture, primary_sampler, primary), primary_gain, apply_gain, offset);
    } else if (secondary.valid) {
        color = panorama_source_gain(sample_projected(secondary_texture, secondary_sampler, secondary), secondary_gain, apply_gain, offset);
    } else {
        color = vec3f(0.0);
    }
    return vec4f(color, 1.0);
}

fn panorama_direct_sample_with_gains(dir_out: vec3f, dir_world: vec3f, primary_gain: vec3f, secondary_gain: vec3f) -> vec4f {
    return panorama_direct_sample_impl(dir_out, dir_world, primary_gain, secondary_gain, true, 0.0);
}

fn panorama_direct_sample_with_offset_gains(dir_out: vec3f, dir_world: vec3f, primary_gain: vec3f, secondary_gain: vec3f) -> vec4f {
    return panorama_direct_sample_impl(dir_out, dir_world, primary_gain, secondary_gain, true, 1.0);
}

fn panorama_direct_sample(dir_out: vec3f, dir_world: vec3f) -> vec4f {
    return panorama_direct_sample_impl(dir_out, dir_world, vec3f(1.0), vec3f(1.0), false, 0.0);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let dir_out = project_output(input.tex_coord);
    let dir_world = world_direction_with_stab(dir_out, u.params[2]);
    return panorama_direct_sample(dir_out, dir_world);
}
`;
