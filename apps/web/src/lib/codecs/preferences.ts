import type { CodecBackendPreference, RimeCutPlatform } from "@rimecut/api";

export function getDefaultCodecPreference(
	platform: RimeCutPlatform,
): CodecBackendPreference {
	switch (platform) {
		case "windows":
			// Windows native decode remains opt-in until the broader device matrix
			// is certified. Loading the plugin must not activate it by default.
			return "web";
		case "web":
		case "macos":
		case "linux":
		case "ios":
		case "android":
			return "web";
		default:
			return assertNever(platform);
	}
}

export function getInitialCodecPreference(
	platform: RimeCutPlatform,
): CodecBackendPreference {
	const override = process.env.NEXT_PUBLIC_RIMECUT_CODEC?.trim();
	if (isCodecBackendPreference(override)) {
		return override;
	}
	return getDefaultCodecPreference(platform);
}

export function isCodecBackendPreference(
	value: unknown,
): value is CodecBackendPreference {
	return (
		typeof value === "string" && value.trim().length > 0 && !value.includes("/")
	);
}

export function formatCodecMode(mode: CodecBackendPreference | "auto"): string {
	switch (mode) {
		case "web":
			return "Web Codec";
		case "native":
			return "Native Codec";
		case "auto":
			return "Auto";
		default:
			return mode;
	}
}

function assertNever(value: never): never {
	throw new Error(`Unsupported codec platform: ${String(value)}`);
}
