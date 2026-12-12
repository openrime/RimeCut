import { describe, expect, test } from "bun:test";
import { EXPORT_FORMAT_VALUES, EXPORT_QUALITY_VALUES } from "./index";
import { buildExportVideoEncoderConfig, getExportVideoCodec } from "./encoder";

describe("export encoder contract", () => {
	test("only exposes H.264 and HEVC hardware export formats", () => {
		expect(EXPORT_FORMAT_VALUES).toEqual(["mp4", "mp4-hevc"]);
		expect(getExportVideoCodec("mp4")).toBe("avc");
		expect(getExportVideoCodec("mp4-hevc")).toBe("hevc");
	});

	test("only exposes efficient, balanced, and high quality presets", () => {
		expect(EXPORT_QUALITY_VALUES).toEqual(["efficient", "balanced", "high"]);
	});

	test("builds the exact hardware-preferred H.264 config used for export", () => {
		expect(
			buildExportVideoEncoderConfig({
				format: "mp4",
				quality: "high",
				width: 4096,
				height: 2160,
				fps: { numerator: 30, denominator: 1 },
			}),
		).toEqual({
			codec: "avc1.640034",
			width: 4096,
			height: 2160,
			bitrate: 100_000_000,
			hardwareAcceleration: "prefer-hardware",
		});
	});

	test("builds a high-tier HEVC config when the target bitrate requires it", () => {
		expect(
			buildExportVideoEncoderConfig({
				format: "mp4-hevc",
				quality: "high",
				width: 4096,
				height: 2160,
				fps: { numerator: 60_000, denominator: 1001 },
			}),
		).toEqual({
			codec: "hev1.1.6.H153.B0",
			width: 4096,
			height: 2160,
			bitrate: 113_100_000,
			hardwareAcceleration: "prefer-hardware",
		});
	});

	test("raises codec levels for high frame-rate pixel throughput", () => {
		expect(
			buildExportVideoEncoderConfig({
				format: "mp4",
				quality: "high",
				width: 4096,
				height: 2160,
				fps: { numerator: 60, denominator: 1 },
			}).codec,
		).toBe("avc1.640034");
		expect(
			buildExportVideoEncoderConfig({
				format: "mp4-hevc",
				quality: "balanced",
				width: 4096,
				height: 2160,
				fps: { numerator: 60, denominator: 1 },
			}).codec,
		).toBe("hev1.1.6.H153.B0");
	});
});
