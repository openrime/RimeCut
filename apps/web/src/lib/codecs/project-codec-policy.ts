import type { CodecBackendPreference, RimeCutPlatform } from "@rimecut/api";

export type ProjectCodecMedia = {
	readonly metadata?: Readonly<Record<string, unknown>>;
};

/** A project uses one complete codec/GPU pair for every timeline clip. */
export function projectDecodePreference({
	platform,
	media,
	configured,
}: {
	platform: RimeCutPlatform;
	media: readonly ProjectCodecMedia[];
	configured: CodecBackendPreference;
}): CodecBackendPreference {
	if (!media.some((item) => item.metadata?.videoCodec === "prores")) {
		return configured;
	}
	return platform === "macos" || platform === "ios" ? "native" : "web";
}

export function projectDecodePreferenceForMedia({
	platform,
	media,
	configured,
}: {
	platform: RimeCutPlatform;
	media: readonly { readonly videoCodec?: string }[];
	configured: CodecBackendPreference;
}): CodecBackendPreference {
	return projectDecodePreference({
		platform,
		media: media.map((item) => ({ metadata: { videoCodec: item.videoCodec } })),
		configured,
	});
}
