import type { CodecBackendPreference, RimeCutPlatform } from "@rimecut/api";

export type ProjectCodecMedia = {
	readonly metadata?: Readonly<Record<string, unknown>>;
};

export type ProresDecodeOverrideReason =
	| "prores-requires-web"
	| "prores-requires-native";

export interface ProjectDecodeSelectionResolution {
	readonly hasProres: boolean;
	readonly preference: CodecBackendPreference;
	readonly overrideReason: ProresDecodeOverrideReason | null;
}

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

export function resolveProjectDecodeSelection({
	platform,
	media,
	requested,
}: {
	platform: RimeCutPlatform;
	media: readonly { readonly videoCodec?: string }[];
	requested: CodecBackendPreference;
}): ProjectDecodeSelectionResolution {
	const hasProres = media.some((item) => item.videoCodec === "prores");
	if (!hasProres) {
		return {
			hasProres: false,
			preference: requested,
			overrideReason: null,
		};
	}
	const preference = projectDecodePreferenceForMedia({
		platform,
		media,
		configured: requested,
	});
	const overrideReason =
		preference === requested
			? null
			: preference === "web"
				? "prores-requires-web"
				: "prores-requires-native";
	return {
		hasProres: true,
		preference,
		overrideReason,
	};
}
