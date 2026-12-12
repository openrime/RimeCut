import type { ExportOptions } from "./index";

export const DEFAULT_EXPORT_OPTIONS = {
	format: "mp4",
	quality: "balanced",
	includeAudio: true,
	resolutionHeight: 1080,
} satisfies ExportOptions;
