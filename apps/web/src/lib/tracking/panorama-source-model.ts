import type { MediaAsset } from "@/lib/media/types";
import { resolvePanoramicMetadata } from "@rimecut/plugin-panorama/runtime";
import { directPanoramaStitchProvider } from "@rimecut/provider-panorama-direct";
import { getEffectivePanoramaCalibration } from "@rimecut/panorama-contract";
import type { PanoramaTrackingSourceModel } from "./panorama-tracking-projection";
type DualLensCalibration = NonNullable<
	Parameters<
		typeof directPanoramaStitchProvider.createCalibration
	>[0]["dualLens"]
>;

function readDualLensCalibration(
	mediaAsset: MediaAsset,
): DualLensCalibration | undefined {
	const dualLens = getEffectivePanoramaCalibration(mediaAsset);
	if (dualLens === null || typeof dualLens !== "object") return undefined;
	const model = (dualLens as { projectionModel?: unknown }).projectionModel;
	if (model !== "equidistant" && model !== "mei" && model !== "double-sphere") {
		return undefined;
	}
	return dualLens as DualLensCalibration;
}

/**
 * Resolves the panorama calibration model for the active media asset, using
 * the same public contract the tracking Worker uses
 * (`directPanoramaStitchProvider.createCalibration`), so the overlay's
 * rotation parity always matches the shader that rendered the frames.
 *
 * `resolvePanoramicMetadata` expects the *whole asset record* — it reads
 * `metadata.panoramic`, `metadata.width/height`, and `metadata.name` itself.
 * Passing the `panoramic` sub-object always yields `undefined`, silently
 * downgrading every dual-fisheye asset to the `equirectangular` parity
 * (pan sign +1 instead of −1), which drifts tracking overlays against the
 * rendered frame at twice the pan speed.
 */
export function resolvePanoramaSourceModel(
	mediaAsset: MediaAsset | null,
): PanoramaTrackingSourceModel {
	if (!mediaAsset) return "equirectangular";
	const panoramic = resolvePanoramicMetadata(mediaAsset);
	if (!panoramic) return "equirectangular";
	return directPanoramaStitchProvider.createCalibration({
		sourceDevice: panoramic.sourceDevice,
		dualLens: readDualLensCalibration(mediaAsset),
	}).kind;
}
