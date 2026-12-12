import {
	getEffectivePanoramaCalibration,
	getPanoramaViewAdapter,
	type PanoramaViewAdapter,
} from "@rimecut/panorama-contract";
import { getStitchBaseProvider } from "./stitch-providers";
import { resolvePanoramicMetadata } from "./detection";

export type { PanoramaViewAdapter };

/** Resolves the shared input-camera basis used by preview gestures and rendering. */
export function resolvePanoramaViewAdapter(
	mediaAsset: Readonly<Record<string, unknown>> | null | undefined,
): PanoramaViewAdapter | null {
	if (!mediaAsset) return null;
	const panorama = resolvePanoramicMetadata(mediaAsset);
	if (!panorama) return null;
	const provider = getStitchBaseProvider();
	if (!provider) return null;

	const calibration = provider.createCalibration({
		sourceDevice: panorama.sourceDevice,
		dualLens: getEffectivePanoramaCalibration(mediaAsset),
	});
	return getPanoramaViewAdapter(calibration.kind);
}
