import type { CodecBackendPreference, RimeCutPlatform } from "@rimecut/api";

export interface ExportBackendPolicyInput {
	readonly platform: RimeCutPlatform;
	/** Router-selected encode backend; `null` means no backend resolved. */
	readonly selected: CodecBackendPreference | null;
	/**
	 * Whether the native plugin's probed `codec_capabilities().encode`
	 * reports any available encode codec on this machine. Drives the
	 * platform gate: a platform with no encoder MFTs (VMs, older GPUs,
	 * stripped installs) exports through the Web pipeline instead of
	 * failing mid-session.
	 */
	readonly nativeEncodeAvailable: boolean;
}

export function resolveExportBackend({
	platform,
	selected,
	nativeEncodeAvailable,
}: ExportBackendPolicyInput): CodecBackendPreference | null {
	if (selected !== "native") return selected;
	// Windows native encode ships behind the runtime MFT probe; other
	// platforms with a selected native backend keep it (their capability
	// registration already gates availability).
	if (platform === "windows" && !nativeEncodeAvailable) return "web";
	return "native";
}
