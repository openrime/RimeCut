import type { FrameRate } from "rimecut-wasm";
import { resolveExportCodecJson } from "rimecut-wasm";
import { frameRateToFloat } from "@/lib/fps/utils";
import type { ExportFormat, ExportQuality } from "./index";
import { calculateExportVideoBitrate, type ExportVideoCodec } from "./bitrate";

interface ExportEncoderConfigParams {
	format: ExportFormat;
	quality: ExportQuality;
	width: number;
	height: number;
	fps: FrameRate;
}

const AVC_LEVELS = [
	{
		maxMacroblocks: 22_080,
		maxMacroblocksPerSecond: 589_824,
		maxBitrate: 135_000_000,
		level: 0x32,
	},
	{
		maxMacroblocks: 36_864,
		maxMacroblocksPerSecond: 983_040,
		maxBitrate: 240_000_000,
		level: 0x33,
	},
	{
		maxMacroblocks: 36_864,
		maxMacroblocksPerSecond: 2_073_600,
		maxBitrate: 240_000_000,
		level: 0x34,
	},
	{
		maxMacroblocks: 139_264,
		maxMacroblocksPerSecond: 4_177_920,
		maxBitrate: 240_000_000,
		level: 0x3c,
	},
	{
		maxMacroblocks: 139_264,
		maxMacroblocksPerSecond: 8_355_840,
		maxBitrate: 480_000_000,
		level: 0x3d,
	},
	{
		maxMacroblocks: 139_264,
		maxMacroblocksPerSecond: 16_711_680,
		maxBitrate: 800_000_000,
		level: 0x3e,
	},
] as const;

const HEVC_LEVELS = [
	{
		maxPixels: 8_912_896,
		maxSamplesPerSecond: 267_386_880,
		maxBitrate: 25_000_000,
		tier: "L",
		level: 150,
	},
	{
		maxPixels: 8_912_896,
		maxSamplesPerSecond: 267_386_880,
		maxBitrate: 100_000_000,
		tier: "H",
		level: 150,
	},
	{
		maxPixels: 8_912_896,
		maxSamplesPerSecond: 534_773_760,
		maxBitrate: 40_000_000,
		tier: "L",
		level: 153,
	},
	{
		maxPixels: 8_912_896,
		maxSamplesPerSecond: 534_773_760,
		maxBitrate: 160_000_000,
		tier: "H",
		level: 153,
	},
	{
		maxPixels: 8_912_896,
		maxSamplesPerSecond: 1_069_547_520,
		maxBitrate: 60_000_000,
		tier: "L",
		level: 156,
	},
	{
		maxPixels: 8_912_896,
		maxSamplesPerSecond: 1_069_547_520,
		maxBitrate: 240_000_000,
		tier: "H",
		level: 156,
	},
	{
		maxPixels: 35_651_584,
		maxSamplesPerSecond: 1_069_547_520,
		maxBitrate: 60_000_000,
		tier: "L",
		level: 180,
	},
	{
		maxPixels: 35_651_584,
		maxSamplesPerSecond: 1_069_547_520,
		maxBitrate: 240_000_000,
		tier: "H",
		level: 180,
	},
	{
		maxPixels: 35_651_584,
		maxSamplesPerSecond: 2_139_095_040,
		maxBitrate: 120_000_000,
		tier: "L",
		level: 183,
	},
	{
		maxPixels: 35_651_584,
		maxSamplesPerSecond: 2_139_095_040,
		maxBitrate: 480_000_000,
		tier: "H",
		level: 183,
	},
	{
		maxPixels: 35_651_584,
		maxSamplesPerSecond: 4_278_190_080,
		maxBitrate: 240_000_000,
		tier: "L",
		level: 186,
	},
	{
		maxPixels: 35_651_584,
		maxSamplesPerSecond: 4_278_190_080,
		maxBitrate: 800_000_000,
		tier: "H",
		level: 186,
	},
] as const;

/**
 * Resolve the video codec for an export container.
 *
 * The format→codec mapping lives in `rimecut-timeline` so the native export
 * driver and the Web encoder resolve `mp4`/`mp4-hevc` identically.
 */
export function getExportVideoCodec(format: ExportFormat): ExportVideoCodec {
	const response = JSON.parse(resolveExportCodecJson(format)) as {
		codec?: ExportVideoCodec;
		error?: string;
	};
	if (response.codec === "avc" || response.codec === "hevc") {
		return response.codec;
	}
	// `ExportFormat` only contains mapped containers. Untyped callers keep the
	// historical AVC default instead of throwing on an unknown container.
	return "avc";
}

function buildAvcCodecString({
	width,
	height,
	bitrate,
	framerate,
}: {
	width: number;
	height: number;
	bitrate: number;
	framerate: number;
}) {
	const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
	const macroblocksPerSecond = macroblocks * framerate;
	const level =
		AVC_LEVELS.find(
			(candidate) =>
				macroblocks <= candidate.maxMacroblocks &&
				macroblocksPerSecond <= candidate.maxMacroblocksPerSecond &&
				bitrate <= candidate.maxBitrate,
		) ?? AVC_LEVELS[AVC_LEVELS.length - 1];
	return `avc1.6400${level.level.toString(16).padStart(2, "0")}`;
}

function buildHevcCodecString({
	width,
	height,
	bitrate,
	framerate,
}: {
	width: number;
	height: number;
	bitrate: number;
	framerate: number;
}) {
	const pixels = width * height;
	const samplesPerSecond = pixels * framerate;
	const level =
		HEVC_LEVELS.find(
			(candidate) =>
				pixels <= candidate.maxPixels &&
				samplesPerSecond <= candidate.maxSamplesPerSecond &&
				bitrate <= candidate.maxBitrate,
		) ?? HEVC_LEVELS[HEVC_LEVELS.length - 1];
	return `hev1.1.6.${level.tier}${level.level}.B0`;
}

export function buildExportVideoEncoderConfig({
	format,
	quality,
	width,
	height,
	fps,
}: ExportEncoderConfigParams): VideoEncoderConfig {
	const codec = getExportVideoCodec(format);
	const bitrate = calculateExportVideoBitrate({
		codec,
		quality,
		width,
		height,
		fps,
	});
	const framerate = frameRateToFloat(fps);
	const codecParams = { width, height, bitrate, framerate };
	// NOTE: framerate is intentionally omitted from VideoEncoderConfig.
	// Chromium interprets `framerate` on `isConfigSupported` /
	// `configure` as a real-time capability constraint — with
	// `prefer-hardware`, a config the hardware can encode (but not in
	// real time) is rejected. RimeCut export is offline; per-sample
	// timestamps drive playback speed, so the nominal framerate is only
	// used to pick the codec level string.
	return {
		codec:
			codec === "avc"
				? buildAvcCodecString(codecParams)
				: buildHevcCodecString(codecParams),
		width,
		height,
		bitrate,
		hardwareAcceleration: "prefer-hardware",
	};
}
