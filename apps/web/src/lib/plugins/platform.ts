import type { RimeCutPlatform } from "@rimecut/api";

declare const __TAURI_PLATFORM__: string | undefined;

export function getCurrentPlatform(): RimeCutPlatform {
	if (typeof __TAURI_PLATFORM__ !== "undefined") {
		const platform = __TAURI_PLATFORM__;
		if (platform === "darwin" || platform === "macos") return "macos";
		if (
			platform === "windows" ||
			platform === "linux" ||
			platform === "ios" ||
			platform === "android"
		) {
			return platform;
		}
	}
	return "web";
}
