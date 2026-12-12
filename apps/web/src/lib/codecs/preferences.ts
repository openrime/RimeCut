import type { CodecBackendPreference, RimeCutPlatform } from "@rimecut/api";

export interface CodecPreferences {
	readonly decode: CodecBackendPreference;
	readonly encode: CodecBackendPreference;
}

export function getDefaultCodecPreferences(
	platform: RimeCutPlatform,
): CodecPreferences {
	switch (platform) {
		case "windows":
			// Windows native decode remains opt-in until the broader device matrix
			// is certified. Loading the plugin must not activate it by default.
			return { decode: "web", encode: "web" };
		case "web":
		case "macos":
		case "linux":
		case "ios":
		case "android":
			return { decode: "web", encode: "web" };
		default:
			return assertNever(platform);
	}
}

export function getInitialCodecPreferences(
	platform: RimeCutPlatform,
): CodecPreferences {
	const override = process.env.NEXT_PUBLIC_RIMECUT_CODEC;
	const [decode, encode, extra] = override?.split("/") ?? [];
	if (extra === undefined && isCodecBackendPreference(decode)) {
		if (encode === undefined) return { decode, encode: decode };
		if (isCodecBackendPreference(encode)) return { decode, encode };
	}
	return getDefaultCodecPreferences(platform);
}

export function isCodecBackendPreference(
	value: unknown,
): value is CodecBackendPreference {
	return value === "native" || value === "web";
}

export function formatCodecMode(
	mode: CodecBackendPreference | "auto",
): "Web Codec" | "Native Codec" | "Auto" {
	switch (mode) {
		case "web":
			return "Web Codec";
		case "native":
			return "Native Codec";
		case "auto":
			return "Auto";
		default:
			return assertNever(mode);
	}
}

function assertNever(value: never): never {
	throw new Error(`Unsupported codec platform: ${String(value)}`);
}
