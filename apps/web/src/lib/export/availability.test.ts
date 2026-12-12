import { afterEach, describe, expect, test } from "bun:test";
import { probeExportEncoder } from "./availability";

const originalVideoEncoder = globalThis.VideoEncoder;

afterEach(() => {
	Object.defineProperty(globalThis, "VideoEncoder", {
		configurable: true,
		value: originalVideoEncoder,
	});
});

describe("probeExportEncoder", () => {
	test("uses the exact hardware-preferred config for the selected export", async () => {
		let observed: VideoEncoderConfig | undefined;
		Object.defineProperty(globalThis, "VideoEncoder", {
			configurable: true,
			value: {
				isConfigSupported: async (config: VideoEncoderConfig) => {
					observed = config;
					return { config, supported: true };
				},
			},
		});

		const result = await probeExportEncoder({
			format: "mp4-hevc",
			quality: "high",
			width: 4096,
			height: 2160,
			fps: { numerator: 30, denominator: 1 },
		});

		expect(result).toEqual({ status: "available" });
		expect(observed).toEqual({
			codec: "hev1.1.6.H150.B0",
			width: 4096,
			height: 2160,
			bitrate: 80_000_000,
			hardwareAcceleration: "prefer-hardware",
		});
	});

	test("reports unsupported and failed hardware probes", async () => {
		Object.defineProperty(globalThis, "VideoEncoder", {
			configurable: true,
			value: {
				isConfigSupported: async (config: VideoEncoderConfig) => ({
					config,
					supported: false,
				}),
			},
		});
		expect(
			await probeExportEncoder({
				format: "mp4",
				quality: "balanced",
				width: 1920,
				height: 1080,
				fps: { numerator: 30, denominator: 1 },
			}),
		).toEqual({ status: "unsupported", reason: "unavailable" });

		Object.defineProperty(globalThis, "VideoEncoder", {
			configurable: true,
			value: {
				isConfigSupported: async () => {
					throw new Error("driver probe failed");
				},
			},
		});
		expect(
			await probeExportEncoder({
				format: "mp4",
				quality: "balanced",
				width: 1920,
				height: 1080,
				fps: { numerator: 30, denominator: 1 },
			}),
		).toEqual({ status: "unsupported", reason: "probe-failed" });
	});
});
