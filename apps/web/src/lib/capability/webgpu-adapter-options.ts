import type { RimeCutPlatform } from "@rimecut/api";

export function webGpuAdapterOptions(
	platform: RimeCutPlatform,
): GPURequestAdapterOptions {
	return platform === "windows" ? {} : { powerPreference: "high-performance" };
}
