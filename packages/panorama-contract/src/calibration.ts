import type {
	PerLensCalibration,
	DualLensCalibration,
} from "@rimecut/media-telemetry";

/** Per-lens intrinsic parameters shared by equidistant and MEI projection. */
export interface FisheyeIntrinsics {
	/** Normalized focal length: fx/calibWidth for telemetry, focalNormForFov() for hardcoded. */
	focalNorm: number;
	/** Optical center X offset from image center, normalized [-0.5, 0.5] */
	cx: number;
	/** Optical center Y offset from image center, normalized [-0.5, 0.5] */
	cy: number;
	/** Radial distortion coefficients (ρ² through ρ¹⁰ terms).
	 *  DJI Osmo 360 requires k4+k5 — truncating to k1-k3 causes UV overflow at 90°. */
	k1: number;
	k2: number;
	k3: number;
	k4: number;
	k5: number;
	k6: number;
	k7: number;
	k8: number;
	k9: number;
	p1: number;
	p2: number;
	/**
	 * Fisheye circle radius as fraction of half-texture-size.
	 * 1.0 = circle fills the full texture width (UV radius 0.5).
	 */
	circleRadius: number;
	/** MEI omnidirectional mirror parameter; unused by equidistant projection. */
	xi: number;
}

/** Calibration for a dual-fisheye camera (front + rear lens). */
export interface DualFisheyeCalibration {
	projectionModel: "equidistant" | "mei";
	front: FisheyeIntrinsics;
	rear: FisheyeIntrinsics;
	/** Legacy relative mounting residual, retained for old metadata. */
	rearRotation: [number, number, number, number];
	/** Absolute source-track reference-to-camera rotations, when available. */
	frontWorldToCameraQ?: [number, number, number, number];
	rearWorldToCameraQ?: [number, number, number, number];
}

/**
 * Compute focalNorm so that the FOV half-angle maps to UV radius = circleRadius * 0.5.
 *
 * At the maximum FOV angle, after distortion correction:
 *   r = focalNorm * theta_d(FOV/2) = circleRadius * 0.5
 *
 * For 0-180° crop (90° half = 90% of 100° half), the UV radius is
 *   focalNorm * theta_d(90°) ≈ 0.9 * circleRadius * 0.5
 * which is proportional to FOV after distortion correction.
 */
function focalNormForFov(
	fovDegrees: number,
	circleRadius: number,
	k1 = 0,
	k2 = 0,
	k3 = 0,
): number {
	const theta = (fovDegrees * 0.5 * Math.PI) / 180;
	const theta2 = theta * theta;
	const theta4 = theta2 * theta2;
	const theta6 = theta4 * theta2;
	const thetaD = theta * (1 + k1 * theta2 + k2 * theta4 + k3 * theta6);
	return (circleRadius * 0.5) / thetaD;
}

function makeIntrinsics(
	fovDegrees: number,
	circleRadius: number,
	k1 = 0,
	k2 = 0,
	k3 = 0,
): FisheyeIntrinsics {
	return {
		focalNorm: focalNormForFov(fovDegrees, circleRadius, k1, k2, k3),
		cx: 0,
		cy: 0,
		k1,
		k2,
		k3,
		k4: 0,
		k5: 0,
		k6: 0,
		k7: 0,
		k8: 0,
		k9: 0,
		p1: 0,
		p2: 0,
		circleRadius,
		xi: 0,
	};
}

const DEFAULT_INTRINSICS: FisheyeIntrinsics = makeIntrinsics(200, 1.0);

/**
 * Device-level calibration presets.
 *
 * circleRadius: measured from reference .insv frames.
 *   Insta360 X3: active circle ≈ 97% of frame half-width.
 *
 * Phase 1: hardcoded from public specs.
 * Future: extract from .insv sv3d box / .osv camd box at import time.
 */
const DEVICE_CALIBRATIONS: Record<string, DualFisheyeCalibration> = {
	insta360: {
		projectionModel: "equidistant",
		front: makeIntrinsics(200, 0.97, -0.018, 0.003, 0),
		rear: makeIntrinsics(200, 0.97, -0.018, 0.003, 0),
		rearRotation: [1, 0, 0, 0],
	},
	dji: {
		projectionModel: "equidistant",
		front: makeIntrinsics(200, 0.97, -0.02, 0.004, 0),
		rear: makeIntrinsics(200, 0.97, -0.02, 0.004, 0),
		rearRotation: [1, 0, 0, 0],
	},
	gopro: {
		projectionModel: "equidistant",
		front: makeIntrinsics(200, 0.97, -0.015, 0.002, 0),
		rear: makeIntrinsics(200, 0.97, -0.015, 0.002, 0),
		rearRotation: [1, 0, 0, 0],
	},
};

const FALLBACK_CALIBRATION: DualFisheyeCalibration = {
	projectionModel: "equidistant",
	front: DEFAULT_INTRINSICS,
	rear: DEFAULT_INTRINSICS,
	rearRotation: [1, 0, 0, 0],
};

function perLensToFisheyeIntrinsics(
	lens: PerLensCalibration,
	model: "equidistant" | "mei",
): FisheyeIntrinsics {
	const w = lens.calibWidth || 1;
	const h = lens.calibHeight || 1;
	const focalNorm = lens.fx / w;
	const cx = lens.cx / w - 0.5;
	const cy = lens.cy / h - 0.5;
	const k = Array.from({ length: 5 }, (_, i) => lens.radialDistortion[i] ?? 0);
	const p1 = lens.tangentialDistortion[0] ?? 0;
	const p2 = lens.tangentialDistortion[1] ?? 0;
	const thetaMax = (100 * Math.PI) / 180;
	const t2 = thetaMax * thetaMax;
	const circleRadius =
		model === "mei"
			? (() => {
					const rho = Math.sin(thetaMax) / (Math.cos(thetaMax) + lens.xi);
					const r2 = rho * rho;
					return (
						2 *
						focalNorm *
						rho *
						(1 +
							k[0] * r2 +
							k[1] * r2 ** 2 +
							k[2] * r2 ** 3 +
							k[3] * r2 ** 4 +
							k[4] * r2 ** 5)
					);
				})()
			: 2 *
				focalNorm *
				thetaMax *
				(1 +
					k[0] * t2 +
					k[1] * t2 ** 2 +
					k[2] * t2 ** 3 +
					k[3] * t2 ** 4 +
					k[4] * t2 ** 5);
	return {
		focalNorm,
		cx,
		cy,
		k1: k[0],
		k2: k[1],
		k3: k[2],
		k4: k[3],
		k5: k[4],
		k6: 0,
		k7: 0,
		k8: 0,
		k9: 0,
		p1,
		p2,
		circleRadius,
		xi: lens.xi,
	};
}

export function getCalibration(
	sourceDevice?: string,
	dualLens?: DualLensCalibration,
): DualFisheyeCalibration {
	if (dualLens) {
		if (dualLens.projectionModel === "double-sphere") {
			throw new Error("Double Sphere calibration cannot use the fisheye path");
		}
		return {
			projectionModel: dualLens.projectionModel,
			front: perLensToFisheyeIntrinsics(
				dualLens.primary,
				dualLens.projectionModel,
			),
			rear: perLensToFisheyeIntrinsics(
				dualLens.secondary,
				dualLens.projectionModel,
			),
			rearRotation: dualLens.secondaryToPrimaryQ,
			frontWorldToCameraQ: dualLens.primaryWorldToCameraQ,
			rearWorldToCameraQ: dualLens.secondaryWorldToCameraQ,
		};
	}

	// No telemetry → hardcoded preset (xi = 0, pinhole degenerate)
	return sourceDevice
		? (DEVICE_CALIBRATIONS[sourceDevice] ?? FALLBACK_CALIBRATION)
		: FALLBACK_CALIBRATION;
}
