import { initializePanoramaCameraGeometry } from "./panorama-direct-shader";
/**
 * `@rimecut/provider-panorama-direct` — Phase 0 Direct dual-fisheye
 * stitcher for `compute.panorama.stitch/v1` (docs/rimecut-refactor.md
 * §14.1.3). Owns the WGSL sources, uniform packing, offscreen thumbnail
 * stitcher, and the CapabilityProvider adapter that `plugin-panorama`'s
 * `getProviders()` re-exports. Kept dependency-only on `panorama-shared`
 * (calibration + contracts) and `@rimecut/media-telemetry` (calibration
 * data types) so the future adaptive provider can sit side-by-side.
 */

import type { CapabilityProvider, RimeCutFeatureModule } from "@rimecut/api";
import type { RuntimeProviderFactory } from "@rimecut/api/headless/host";
import {
	DIRECT_PANORAMA_PROVIDER_ID,
	directPanoramaStitchProvider,
} from "./adapter";

export {
	initializePanoramaCameraGeometry,
	PANORAMA_DIRECT_SHADER_ID,
	PANORAMA_DIRECT_WGSL_SOURCE,
	getOpticalSeamNormal,
	packDirectCalibration,
	packDirectFusedProjectionParams,
	packDirectParams,
	type DirectProjectionCalibration,
	type PanoramaDescriptor,
} from "./panorama-direct-shader";

export {
	applyPoseChainToUv,
	buildTrackingPoseChain,
	equirectUvToDirection,
	extractPanoramaPose,
	rawUvToTrackingUv,
	trackingUvToRawUv,
	type DirectTrackingPose,
	type DirectTrackingPoseChain,
	type DirectTrackingPosePass,
	type DirectTrackingQuat,
} from "./tracking-chain";

export { DirectStitcher } from "./thumbnail/direct-stitcher";

export {
	BLEND_HALF_WIDTH_RAD,
	DEFAULT_FOV_DEG,
	DIRECT_STITCH_WGSL_SOURCE,
	INPUT_SQUARE_PX,
} from "./thumbnail/direct-stitch-shader";

export { renderPanoramaThumbnail } from "./stitch-thumbnail";

export {
	DIRECT_PANORAMA_PROVIDER_ID,
	directPanoramaStitchProvider,
	toDirectPanoramaCalibration,
} from "./adapter";

export function createPanoramaDirectProviderFactory(): RuntimeProviderFactory {
	const descriptor = {
		providerId: DIRECT_PANORAMA_PROVIDER_ID,
		capability: "compute.panorama.stitch/v1",
		capabilityVersion: "v1",
		priority: "fallback" as const,
		platforms: ["web", "macos", "windows", "linux", "ios", "android"] as const,
	};
	return {
		descriptor,
		async acquire() {
			await initializePanoramaCameraGeometry();
			return {
				descriptor,
				implementation: directPanoramaStitchProvider,
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {},
			};
		},
	};
}

export const panoramaDirectProviderModule: RimeCutFeatureModule = {
	id: DIRECT_PANORAMA_PROVIDER_ID,
	name: "RimeCut Direct Panorama Provider",
	i18n: {
		namespace: "provider.panorama-direct",
		messages: {
			en: { "stitch_mode.direct": "Direct" },
			"zh-CN": { "stitch_mode.direct": "直接拼接" },
			"zh-TW": { "stitch_mode.direct": "直接拼接" },
			ja: { "stitch_mode.direct": "ダイレクト" },
			es: { "stitch_mode.direct": "Directo" },
			de: { "stitch_mode.direct": "Direkt" },
			fr: { "stitch_mode.direct": "Direct" },
			it: { "stitch_mode.direct": "Diretto" },
			nl: { "stitch_mode.direct": "Direct" },
		},
	},
	init: () => initializePanoramaCameraGeometry(),
	initWorker: () => initializePanoramaCameraGeometry(),
	getHandlers: () => [],
	getProviders(): readonly CapabilityProvider[] {
		return [
			{
				providerId: DIRECT_PANORAMA_PROVIDER_ID,
				capability: "compute.panorama.stitch/v1",
				implementation: directPanoramaStitchProvider,
				source: "manifest",
			},
		];
	},
};

export default panoramaDirectProviderModule;
