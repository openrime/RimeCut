import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	CODEC_BACKEND_API_VERSION,
	type CodecBackendExtension,
	type CodecCapabilities,
} from "@rimecut/api/plugin";
import { buildWebCodecBackend } from "@rimecut/provider-web-codec";
import { featureRegistry } from "@/lib/plugins/registry";
import { probeExportEncoder, resolveExportJobBackend } from "./availability";

const originalVideoEncoder = globalThis.VideoEncoder;

beforeEach(async () => {
	const router = featureRegistry.getCodecBackendRouter();
	if (!router.get("web")) {
		router.register(buildWebCodecBackend("web"));
	}
	await router.select("web");
});

afterEach(async () => {
	Object.defineProperty(globalThis, "VideoEncoder", {
		configurable: true,
		value: originalVideoEncoder,
	});
	const router = featureRegistry.getCodecBackendRouter();
	if (!router.get("web")) {
		router.register(buildWebCodecBackend("web"));
	}
	await router.select("web");
	for (const id of ["native", "com.acme.vaapi-codec"] as const) {
		if (router.get(id)) {
			await router.unregister(id);
		}
	}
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

		expect(result).toEqual({
			status: "available",
			backend: "web",
			fallbackReason: null,
		});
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

	test("falls back to probing WebCodecs with encoder-unavailable when active native backend is decoder-only", async () => {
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
				available: false,
				codecs: [],
				containers: [],
				audioMux: false,
				gpuInput: false,
			},
		};
		const nativeBackend: CodecBackendExtension = {
			id: "native",
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => capabilities,
		};
		const router = featureRegistry.getCodecBackendRouter();
		expect(router.register(nativeBackend)).toBe(true);
		expect(await router.select("native")).toBe(true);

		Object.defineProperty(globalThis, "VideoEncoder", {
			configurable: true,
			value: {
				isConfigSupported: async (config: VideoEncoderConfig) => ({
					config,
					supported: true,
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
				includeAudio: true,
			}),
		).toEqual({
			status: "available",
			backend: "web",
			fallbackReason: "encoder-unavailable",
		});
	});

	test("uses native capabilities when supported and probes WebCodecs fallback for audioMux or unsupported codec", async () => {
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
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => capabilities,
		};
		const router = featureRegistry.getCodecBackendRouter();
		expect(router.register(nativeBackend)).toBe(true);
		expect(await router.select("native")).toBe(true);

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
		).toEqual({
			status: "available",
			backend: "native",
			fallbackReason: null,
		});
		expect(webProbeCalls).toBe(0);

		// Video-only HEVC is not supported by native -> probes WebCodecs fallback.
		expect(
			await probeExportEncoder({
				format: "mp4-hevc",
				quality: "balanced",
				width: 1920,
				height: 1080,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: false,
			}),
		).toEqual({
			status: "available",
			backend: "web",
			fallbackReason: "codec-unsupported",
		});
		expect(webProbeCalls).toBe(1);

		// Audio requested when native audioMux is false -> probes WebCodecs fallback.
		expect(
			await probeExportEncoder({
				format: "mp4-hevc",
				quality: "balanced",
				width: 1920,
				height: 1080,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({
			status: "available",
			backend: "web",
			fallbackReason: "audio-mux-unsupported",
		});
		expect(webProbeCalls).toBe(2);

		// Audio requested for H.264 when WebCodecs also rejects H.264 -> unsupported.
		expect(
			await probeExportEncoder({
				format: "mp4",
				quality: "balanced",
				width: 1920,
				height: 1080,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({ status: "unsupported", reason: "unavailable" });
		expect(webProbeCalls).toBe(3);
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
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => capabilities,
		};
		const router = featureRegistry.getCodecBackendRouter();
		expect(router.register(nativeBackend)).toBe(true);
		expect(await router.select("native")).toBe(true);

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
		).toEqual({
			status: "available",
			backend: "native",
			fallbackReason: null,
		});
		expect(
			await probeExportEncoder({
				format: "mp4-hevc",
				quality: "balanced",
				width: 3840,
				height: 1920,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({
			status: "available",
			backend: "native",
			fallbackReason: null,
		});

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
		).toEqual({
			status: "available",
			backend: "native",
			fallbackReason: null,
		});

		// When WebCodecs supports a configuration that exceeds native maxDimensions,
		// report explicit dimensions-exceeded Web fallback.
		Object.defineProperty(globalThis, "VideoEncoder", {
			configurable: true,
			value: {
				isConfigSupported: async (config: VideoEncoderConfig) => ({
					config,
					supported: true,
				}),
			},
		});
		expect(
			await probeExportEncoder({
				format: "mp4",
				quality: "balanced",
				width: 7680,
				height: 3840,
				fps: { numerator: 30, denominator: 1 },
				includeAudio: true,
			}),
		).toEqual({
			status: "available",
			backend: "web",
			fallbackReason: "dimensions-exceeded",
		});
	});

	test("reports unsupported without Web fallback when the active codec backend is in a terminal error state", async () => {
		const router = featureRegistry.getCodecBackendRouter();
		expect(
			router.register({
				id: "native",
				binding: "native",
				apiVersion: CODEC_BACKEND_API_VERSION,
				capabilities: () => ({
					protocolVersion: 4,
					platform: "windows",
					decode: {
						available: false,
						codecs: [],
						sourceKinds: [],
						gpuInterop: "none",
						dualTrack: false,
					},
					encode: {
						available: false,
						codecs: [],
						containers: [],
						audioMux: false,
						gpuInput: false,
					},
				}),
			}),
		).toBe(true);
		expect(await router.select("native")).toBe(false);

		let webProbeCalls = 0;
		Object.defineProperty(globalThis, "VideoEncoder", {
			configurable: true,
			value: {
				isConfigSupported: async (config: VideoEncoderConfig) => {
					webProbeCalls += 1;
					return { config, supported: true };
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
		).toEqual({ status: "unsupported", reason: "unavailable" });
		expect(webProbeCalls).toBe(0);
	});

	test("resolveExportJobBackend honors explicit job overrides while falling back cleanly for third-party native backends", () => {
		const snapshot = {
			configured: "com.acme.vaapi-codec",
			selected: "com.acme.vaapi-codec",
			epoch: 3,
			terminalError: null,
			autoFallbackCount: 0 as const,
			capabilities: {
				protocolVersion: 4,
				platform: "linux" as const,
				decode: {
					available: true,
					codecs: ["h264" as const],
					sourceKinds: ["native-path" as const],
					gpuInterop: "none" as const,
					dualTrack: false,
				},
				encode: {
					available: false,
					codecs: [],
					containers: [],
					audioMux: false,
					gpuInput: false,
				},
			},
		};

		expect(
			resolveExportJobBackend({
				snapshot,
				backendBinding: "native",
				format: "mp4",
				width: 1920,
				height: 1080,
				includeAudio: true,
			}),
		).toEqual({
			backend: "web",
			fallbackReason: "encoder-unavailable",
			globalBackend: "com.acme.vaapi-codec",
		});

		expect(
			resolveExportJobBackend({
				snapshot,
				backendBinding: "native",
				format: "mp4",
				width: 1920,
				height: 1080,
				includeAudio: true,
				explicitBackend: "com.acme.vaapi-codec",
			}),
		).toEqual({
			backend: "com.acme.vaapi-codec",
			fallbackReason: null,
			globalBackend: "com.acme.vaapi-codec",
		});
	});
});
