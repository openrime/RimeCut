import type { RimeCutFeatureModule } from "@rimecut/api";
import { panoramaThumbnailHandlers } from "./thumbnail";

export {
	buildPanoramaSphereSource,
	PANORAMA_SPHERE_ERP_SIZE,
} from "./sphere-source";
export { panoramaThumbnailSampler } from "./thumbnail";
export { setStitchProviderEntries } from "./stitch-providers";

const workerFeature: RimeCutFeatureModule = {
	id: "panorama",
	name: "Panorama",
	getHandlers: () => panoramaThumbnailHandlers,
};

export default workerFeature;

export {
	detectPanoramic,
	getMediaSourceFileName,
	resolvePanoramicMetadata,
	type PanoramicMetadata,
	type PanoramicProjection,
} from "./detection";
export {
	clampPanoramaProjection,
	getStabilizationTargetBasis,
	readPanoramaFromParams,
	type PanoramaDescriptor,
} from "./scene";
export {
	resolvePanoramaViewAdapter,
	type PanoramaViewAdapter,
} from "./view-adapter";
export {
	getPanoramaOutputDirection,
	type PanoramaOutputDirection,
} from "./output-direction";

export {
	PanoramaContinuity,
	prepareStateKey as panoramaPrepareStateKey,
	SEEK_DISCONTINUITY_US as PANORAMA_SEEK_DISCONTINUITY_US,
} from "./continuity";
