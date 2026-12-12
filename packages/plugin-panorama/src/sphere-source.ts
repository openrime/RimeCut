import {
	PANORAMA_SPHERE_SOURCE_PREFIX,
	type PanoramaRenderFrameContext,
	type PanoramaRenderPass,
	type PanoramaStitchProvider,
} from "@rimecut/panorama-contract";
import { PANORAMA_MODE_DEFAULTS } from "./constants";

export const PANORAMA_SPHERE_ERP_SIZE = { width: 1024, height: 512 } as const;

/** One neutral projection over the frame the selected provider already paired. */
export function buildPanoramaSphereSource(
	provider: PanoramaStitchProvider,
	frame: PanoramaRenderFrameContext,
): readonly PanoramaRenderPass[] {
	return provider
		.buildRenderFrame({
			...frame,
			outputWidth: PANORAMA_SPHERE_ERP_SIZE.width,
			outputHeight: PANORAMA_SPHERE_ERP_SIZE.height,
			requestedStitchMode: "direct",
			projection: { ...frame.projection, ...PANORAMA_MODE_DEFAULTS.erp },
			outputTapRequested: false,
		})
		.passes.filter((pass) => !pass.captureOnly)
		.map((pass) => ({
			...pass,
			captureOnly: true,
			captureId: PANORAMA_SPHERE_SOURCE_PREFIX + (frame.rearPtsUs ?? ""),
		}));
}
