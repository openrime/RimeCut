import { resolveExportBitrateJson } from "rimecut-wasm";
import type { FrameRate } from "rimecut-wasm";
import type { ExportQuality } from "./index";

export type ExportVideoCodec = "avc" | "hevc";

export interface ExportBitrateParams {
	codec: ExportVideoCodec;
	quality: ExportQuality;
	width: number;
	height: number;
	fps: FrameRate;
}

interface ExportBitrateResponse {
	bitrate?: number;
	error?: string;
}

/**
 * Bitrate of the (intentionally silent) audio track. This is a container
 * constant, not part of the video ladder Rust owns.
 */
export const EXPORT_AUDIO_BITRATE = 192_000;

/**
 * Resolve the export video bitrate (bits per second).
 *
 * The ladder itself (4K/8K anchors, 0.75 pixel curve, `sqrt(fps / 30)` scale,
 * 100 kbps rounding and the 1 Mbps floor) lives only in
 * `rust/crates/rimecut-timeline/src/export_plan.rs`; the native export driver
 * calls the same function, so Web and native encoders cannot drift.
 */
export function calculateExportVideoBitrate({
	codec,
	quality,
	width,
	height,
	fps,
}: ExportBitrateParams): number {
	const response = JSON.parse(
		resolveExportBitrateJson(
			JSON.stringify({ codec, quality, width, height, fps }),
		),
	) as ExportBitrateResponse;
	if (typeof response.bitrate !== "number") {
		throw new Error(
			response.error ?? "rimecut-wasm rejected the export bitrate request",
		);
	}
	return response.bitrate;
}

export function formatExportBitrateMbps(bitrate: number): string {
	return (bitrate / 1_000_000).toFixed(1);
}
