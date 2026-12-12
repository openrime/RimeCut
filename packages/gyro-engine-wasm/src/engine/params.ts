/**
 * Provider-owned packing and diffing for stabilizer runtime params.
 *
 * The numeric conventions mirror the WASM `StabilizerEngine` surface and are
 * shared by the process-global bridge and the session-scoped API
 * (docs/plans/2026-09-11-wave3-production-authority-cutover.md Stream A).
 */

import type { GyroStabilizerRuntimeParams } from "@rimecut/gyro-contract";
import type { FrameTimestampAnchor } from "@rimecut/media-telemetry";
import { readoutCenterFraction } from "./frame-timing";

export function needsReSmooth(
	prev: GyroStabilizerRuntimeParams | undefined,
	next: GyroStabilizerRuntimeParams,
): boolean {
	if (!prev) return true;
	return (
		(next.smoothingMethod === 10 &&
			(prev.panoramic !== next.panoramic ||
				prev.fps !== next.fps ||
				prev.frameReadoutTime !== next.frameReadoutTime ||
				prev.syncOffset !== next.syncOffset ||
				prev.syncDriftPpm !== next.syncDriftPpm)) ||
		prev.smoothingMethod !== next.smoothingMethod ||
		prev.smoothness !== next.smoothness ||
		prev.fixedRoll !== next.fixedRoll ||
		prev.fixedPitch !== next.fixedPitch ||
		prev.fixedYaw !== next.fixedYaw
	);
}

export function needsReTransform(
	prev: GyroStabilizerRuntimeParams | undefined,
	next: GyroStabilizerRuntimeParams,
): boolean {
	if (!prev) return true;
	return (
		prev.fov !== next.fov ||
		prev.lensCorrectionAmount !== next.lensCorrectionAmount ||
		prev.syncOffset !== next.syncOffset ||
		prev.syncDriftPpm !== next.syncDriftPpm ||
		prev.rollingShutterEnabled !== next.rollingShutterEnabled ||
		prev.frameReadoutTime !== next.frameReadoutTime ||
		prev.frameReadoutDirection !== next.frameReadoutDirection ||
		prev.width !== next.width ||
		prev.height !== next.height ||
		prev.fps !== next.fps ||
		prev.duration !== next.duration
	);
}

export function buildSmoothParams(
	params: Pick<
		GyroStabilizerRuntimeParams,
		| "smoothingMethod"
		| "smoothness"
		| "panoramic"
		| "fps"
		| "frameReadoutTime"
		| "fixedRoll"
		| "fixedPitch"
		| "fixedYaw"
	>,
	anchor?: FrameTimestampAnchor,
): Float64Array {
	if (params.smoothingMethod === 10)
		return new Float64Array([
			params.smoothness,
			params.fps,
			params.panoramic ? 1 : 0,
			params.frameReadoutTime,
			...(anchor ? [readoutCenterFraction(anchor)] : []),
		]);
	if (params.smoothingMethod === 3) {
		return new Float64Array([
			params.fixedRoll,
			params.fixedPitch,
			params.fixedYaw,
		]);
	}
	throw new Error(
		"Unsupported Public smoothing method: " + params.smoothingMethod,
	);
}

export function packFrameReadoutTime(
	params: GyroStabilizerRuntimeParams,
): number {
	if (!params.rollingShutterEnabled || params.frameReadoutTime <= 0) return 0;
	switch (params.frameReadoutDirection) {
		case "bottom-to-top":
			return -params.frameReadoutTime;
		case "left-to-right":
			return 10_000 + params.frameReadoutTime;
		case "right-to-left":
			return -(10_000 + params.frameReadoutTime);
		default:
			return params.frameReadoutTime;
	}
}
