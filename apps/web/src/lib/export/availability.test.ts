import { afterEach, describe, expect, test } from "bun:test";
import {
	CODEC_BACKEND_API_VERSION,
	type CodecBackendExtension,
	type CodecCapabilities,
} from "@rimecut/api/plugin";
import { featureRegistry } from "@/lib/plugins/registry";
import { probeExportEncoder } from "./availability";

const originalVideoEncoder = globalThis.VideoEncoder;

afterEach(async () => {
	Object.defineProperty(globalThis, "VideoEncoder", {
		configurable: true,
		value: originalVideoEncoder,
	});
	const router = featureRegistry.getCodecBackendRouter();
	if (router.get("native")) {
		await router.unregister("native");
	}
	await router.selectEncode("web");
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

	test("uses native capabilities for video-only export and probes WebCodecs fallback when native audioMux is false", async () => {
		const capabilities: CodecCapabilities = {
			protocolVersion: 4,
			platform: "android",
			decode: {
				available: true,
				codecs: ["h264", "hevc"],
				sourceKinds: ["file", "content-uri"],
				gpuInterop: "ahardwarebuffer",
				dualTrack: false,
			},
			encode: {
				available: true,
				codecs: ["h264"],
				containers: ["mp4"],
				audioMux: false,
				gpuInput: true,
			},
		};
		const nativeBackend: CodecBackendExtension = {
			id: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => capabilities,
		};
		const router = featureRegistry.getCodecBackendRouter();
		expect(router.register(nativeBackend)).toBe(true);
		expect(await router.selectEncode("native")).toBe(true);

		let webProbeCalls = 0;
		Object.defineProperty(globalThis, "VideoEncoder", {
			configurable: true,
			value: {
				isConfigSupported: async (config: VideoEncoderConfig) => {
					webProbeCalls += 1;
					return { config, supported: config.codec.startsWith("hev1") };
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
				includeAudio: false,
			}),
		).toEqual({ status: "available" });
		expect(
			await probeExportEncoder({
				format: "mp4-hevc",
				quality: "balanced",
				width: 1920,
				height: 1080,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: false,
			}),
		).toEqual({ status: "unsupported", reason: "unavailable" });
		expect(webProbeCalls).toBe(0);

		expect(
			await probeExportEncoder({
				format: "mp4-hevc",
				quality: "balanced",
				width: 1920,
				height: 1080,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({ status: "available" });
		expect(webProbeCalls).toBe(1);
	});

	test("enforces native encode maxDimensions for 4K and 8K H.264/HEVC probes", async () => {
		const capabilities: CodecCapabilities = {
			protocolVersion: 4,
			platform: "windows",
			decode: {
				available: true,
				codecs: ["h264", "hevc"],
				sourceKinds: ["file", "native-path"],
				gpuInterop: "d3d11",
				dualTrack: true,
			},
			encode: {
				available: true,
				codecs: ["h264", "hevc"],
				containers: ["mp4"],
				audioMux: true,
				gpuInput: true,
				maxDimensions: {
					h264: { width: 4096, height: 2304 },
					hevc: { width: 8192, height: 4320 },
				},
			},
		};
		const nativeBackend: CodecBackendExtension = {
			id: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => capabilities,
		};
		const router = featureRegistry.getCodecBackendRouter();
		expect(router.register(nativeBackend)).toBe(true);
		expect(await router.selectEncode("native")).toBe(true);

		// 2:1 4K (3840x1920) fits both H.264 and HEVC hardware limits.
		expect(
			await probeExportEncoder({
				format: "mp4",
				quality: "balanced",
				width: 3840,
				height: 1920,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({ status: "available" });
		expect(
			await probeExportEncoder({
				format: "mp4-hevc",
				quality: "balanced",
				width: 3840,
				height: 1920,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({ status: "available" });

		// 2:1 8K (7680x3840) exceeds H.264 width ceiling (4096) and fits HEVC (8192).
		expect(
			await probeExportEncoder({
				format: "mp4",
				quality: "balanced",
				width: 7680,
				height: 3840,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({ status: "unsupported", reason: "unavailable" });
		expect(
			await probeExportEncoder({
				format: "mp4-hevc",
				quality: "balanced",
				width: 7680,
				height: 3840,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({ status: "available" });
	});
});
