import type { CodecBackendPreference } from "@rimecut/api";
import type { FrameRate } from "rimecut-wasm";
import type { ExportSaveTarget } from "./save-target";
import type { StreamingExportOutput } from "./streaming-output";
import { EXPORT_MIME_TYPES } from "./mime-types";

export const EXPORT_QUALITY_VALUES = ["efficient", "balanced", "high"] as const;

export const EXPORT_FORMAT_VALUES = ["mp4", "mp4-hevc"] as const;

export const EXPORT_RESOLUTION_PRESETS = [
	{ label: "HD (720P)", height: 720 },
	{ label: "FHD (1080P)", height: 1080 },
	{ label: "2K (1440P)", height: 1440 },
	{ label: "4K (2160P)", height: 2160 },
	{ label: "8K (4320P)", height: 4320 },
] as const;

export type ExportResolutionHeight =
	(typeof EXPORT_RESOLUTION_PRESETS)[number]["height"];

export type ExportFormat = (typeof EXPORT_FORMAT_VALUES)[number];
export type ExportQuality = (typeof EXPORT_QUALITY_VALUES)[number];

export interface ExportOptions {
	/** Omitted for project/Main Scene export; set by an explicit scene export. */
	sceneId?: string;
	format: ExportFormat;
	quality: ExportQuality;
	fps?: FrameRate;
	includeAudio?: boolean;
	resolutionHeight?: ExportResolutionHeight;
	/** Pre-picked user save destination; omit to use the default flow. */
	saveTarget?: ExportSaveTarget | null;
	/**
	 * Optional explicit export codec backend override (for diagnostics or
	 * headless callers). Standard UI exports leave this unset and follow the
	 * active global codec backend with per-job WebCodecs fallback when needed.
	 */
	backend?: CodecBackendPreference;
}

export interface ExportResult {
	success: boolean;
	error?: string;
	errorCode?:
		| "main-scene-empty"
		| "scene-empty"
		| "scene-not-found"
		| "main-scene-not-found";
	cancelled?: boolean;
	/** Final streamed output, only present on success. */
	output?: StreamingExportOutput;
}

export interface ExportState {
	isExporting: boolean;
	progress: number;
	rtf: number | null;
	result: ExportResult | null;
}

export {
	DEFAULT_EXPORT_RTF_WINDOW_MS,
	ExportRtfTracker,
	formatExportRtf,
	type ExportRtfSampleInput,
	type ExportRtfTrackerOptions,
} from "./rtf";

export function getExportMimeType({
	format,
}: {
	format: ExportFormat;
}): string {
	return EXPORT_MIME_TYPES[format];
}

export function getExportFileExtension({
	format,
}: {
	format: ExportFormat;
}): string {
	if (format === "mp4-hevc") return ".mp4";
	return `.${format}`;
}
