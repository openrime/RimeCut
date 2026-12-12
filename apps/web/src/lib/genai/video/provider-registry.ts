import { minimaxH3Adapter } from "./minimax-h3-adapter";
import { seedanceAdapter } from "./seedance-adapter";
import type { VideoProviderAdapter, VideoProviderId } from "./types";

const VIDEO_PROVIDERS = {
	seedance: seedanceAdapter,
	"minimax-h3": minimaxH3Adapter,
} satisfies Record<VideoProviderId, VideoProviderAdapter>;

const DEFAULT_VIDEO_RESOLUTIONS = {
	seedance: "720p",
	"minimax-h3": "768P",
} as const satisfies Record<VideoProviderId, string>;

export function getDefaultVideoResolution(providerId: VideoProviderId): string {
	return DEFAULT_VIDEO_RESOLUTIONS[providerId];
}

export function getVideoProvider(
	providerId: VideoProviderId,
): VideoProviderAdapter {
	const adapter = (VIDEO_PROVIDERS as Record<string, VideoProviderAdapter>)[
		providerId
	];
	if (!adapter) {
		throw new Error(`Unknown video provider "${providerId}".`);
	}
	return adapter;
}
