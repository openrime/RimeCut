import type { AnyInjectionHandler, AssetThumbnailSampler } from "@rimecut/api";
import { panoramaPlan, panoramaSample } from "./sampler";
import { resolvePanoramicMetadata } from "../detection";

/** Worker-safe timeline sampler; GPU resources belong to its host namespace. */
export const panoramaThumbnailSampler: AssetThumbnailSampler = {
	claims({ asset }) {
		const pano = resolvePanoramicMetadata(asset);
		return pano?.needsStitching === true;
	},
	plan: panoramaPlan,
	sample: panoramaSample,
};

export const panoramaThumbnailHandlers: readonly AnyInjectionHandler[] = [
	{
		featureId: "panorama",
		point: "timeline.thumbnailSampler",
		handle: ({ asset }) =>
			panoramaThumbnailSampler.claims({ asset })
				? panoramaThumbnailSampler
				: undefined,
	},
];
