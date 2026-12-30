import { describe, expect, test } from "bun:test";
import {
	CODEC_BACKEND_API_VERSION,
	NATIVE_CODEC_PROTOCOL_MAJOR,
	type CodecBackendExtension,
} from "@rimecut/api";
import type {
	ExportJobRequest,
	ExportResult,
	MediaSourceDescriptor,
	ProjectDocument,
	SessionDescriptor,
} from "@rimecut/api/headless";
import type { InvokeArgs, InvokeOptions } from "@tauri-apps/api/core";
import { featureRegistry } from "@/lib/plugins/registry";
import {
	createTauriExportAudioBridge,
	encodeRca1AudioPacket,
	type ExportAudioWindowEvent,
} from "./native-export-audio";
import { TauriHeadlessEngine, type TauriInvoke } from "./tauri-engine";

const sceneTracksPayload = {
	tracks: {
		main: {
			id: "main-track",
			name: "Main",
			type: "video",
			elements: [],
			isMain: true,
			muted: false,
			hidden: false,
		},
		overlay: [],
		audio: [],
	},
};

const documentWithTracks: ProjectDocument = {
	projectId: "audio-export-project",
	schemaVersion: 2,
	revision: { counter: 1, hash: "1".repeat(64) },
	metadata: {
		title: "Audio export",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "macos", appVersion: "0.5.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1_000_000,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48_000,
		channels: 2,
	},
	scenes: [
		{
			sceneId: "scene-main",
			name: "Main",
			isMain: true,
			payload: sceneTracksPayload,
		},
	],
};

const sessionDescriptor: SessionDescriptor = {
	sessionId: "audio-session",
	state: "ready",
	projectId: documentWithTracks.projectId,
	revision: documentWithTracks.revision,
	providers: {},
};

describe("encodeRca1AudioPacket", () => {
	test("encodes RCA1 header and interleaves planar f32 channels in little-endian order", () => {
		// Planar layout: [L0, L1, L2, R0, R1, R2]
		const planar = new Float32Array([0.25, -0.5, 1.0, -0.25, 0.5, -1.0]);
		const packet = encodeRca1AudioPacket(
			{
				samples: planar,
				sampleRate: 48_000,
				numberOfChannels: 2,
			},
			3,
		);
		expect(packet.byteLength).toBe(20 + 3 * 2 * 4);
		const view = new DataView(
			packet.buffer,
			packet.byteOffset,
			packet.byteLength,
		);
		expect(
			String.fromCharCode(
				view.getUint8(0),
				view.getUint8(1),
				view.getUint8(2),
				view.getUint8(3),
			),
		).toBe("RCA1");
		expect(view.getUint32(4, true)).toBe(1);
		expect(view.getUint32(8, true)).toBe(48_000);
		expect(view.getUint32(12, true)).toBe(2);
		expect(view.getUint32(16, true)).toBe(3);

		const interleaved: number[] = [];
		for (let i = 0; i < 6; i += 1) {
			interleaved.push(view.getFloat32(20 + i * 4, true));
		}
		expect(interleaved).toEqual([0.25, -0.25, -0.5, 0.5, 1.0, -1.0]);
	});

	test("rejects mismatched planar sample length or invalid channel count", () => {
		expect(() =>
			encodeRca1AudioPacket(
				{
					samples: new Float32Array(4),
					sampleRate: 48_000,
					numberOfChannels: 2,
				},
				3,
			),
		).toThrow("Planar audio buffer length");
		expect(() =>
			encodeRca1AudioPacket(
				{
					samples: new Float32Array(0),
					sampleRate: 48_000,
					numberOfChannels: 0,
				},
				0,
			),
		).toThrow("Unsupported RCA1 channel count");
	});
});

describe("Tauri export audio bridge", () => {
	test("renders requested audio windows over RCA1 IPC and disposes on completion", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const rawCalls: Array<{
			cmd: string;
			args?: InvokeArgs;
			options?: InvokeOptions;
		}> = [];
		let sourceDisposed = 0;
		const exportResult = Promise.withResolvers<ExportResult>();
		let startArgs: Record<string, unknown> | undefined;

		const bridge = createTauriExportAudioBridge({
			invokeRaw: async <T>(
				cmd: string,
				args?: InvokeArgs,
				options?: InvokeOptions,
			): Promise<T> => {
				rawCalls.push({ cmd, args, options });
				return undefined as T;
			},
			listen: async (event, handler) => {
				listeners.set(event, (payload) => handler(payload as never));
				return () => {
					listeners.delete(event);
				};
			},
			createAudioSource: async ({ sampleRate, mediaAssets }) => {
				expect(sampleRate).toBe(48_000);
				expect(mediaAssets).toHaveLength(1);
				expect(mediaAssets[0]?.id).toBe("clip-1");
				return {
					async renderSamples(startSample, sampleCount) {
						expect(startSample).toBe(1024);
						const samples = new Float32Array(sampleCount * 2);
						for (let i = 0; i < sampleCount; i += 1) {
							samples[i] = 0.5;
							samples[sampleCount + i] = -0.5;
						}
						return {
							samples,
							sampleRate,
							numberOfChannels: 2,
						};
					},
					async dispose() {
						sourceDisposed += 1;
					},
				};
			},
		});
		// Force binding active regardless of ambient singleton CodecBackendRouter state.
		bridge.shouldBind = () => true;

		const invoke: TauriInvoke = async <T>(
			cmd: string,
			args?: Record<string, unknown>,
		): Promise<T> => {
			if (cmd === "headless_open_session") return sessionDescriptor as T;
			if (cmd === "headless_open_media") return { mediaId: "clip-1" } as T;
			if (cmd === "headless_snapshot") return documentWithTracks as T;
			if (cmd === "headless_export_start") {
				startArgs = args;
				return "running" as T;
			}
			if (cmd === "headless_export_progress") {
				return {
					jobId: "job-audio-1",
					status: "running",
					completedMicroseconds: 500_000,
					totalMicroseconds: 1_000_000,
				} as T;
			}
			if (cmd === "headless_export_result") return exportResult.promise as T;
			if (cmd === "headless_dispose") return undefined as T;
			throw new Error(`unexpected command ${cmd}`);
		};

		const engine = new TauriHeadlessEngine({
			invoke,
			capabilities: [],
			listen: async () => () => {},
			exportAudioBridge: bridge,
		});

		const session = await engine.openSession({ document: documentWithTracks });
		const mediaSource: MediaSourceDescriptor = {
			mediaId: "clip-1",
			kind: "native-path",
			locator: "/Users/test/video.mp4",
			telemetry: { name: "video.mp4", type: "video" },
		};
		await session.openMedia(mediaSource);

		const request: ExportJobRequest = {
			sessionId: sessionDescriptor.sessionId,
			jobId: "job-audio-1",
			sceneId: "scene-main",
			destination: {
				mediaId: "out",
				kind: "pool",
				locator: "exports/out.mp4",
			},
			startMicroseconds: 0,
			endMicroseconds: 1_000_000,
			encoderConfig: { includeAudio: true },
		};

		const job = session.export(request);
		const pendingResult = job.result();

		// Wait until headless_export_start registers and the audio listener is active.
		for (let i = 0; i < 20 && !startArgs; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		expect(startArgs?.hostAudioChannels).toBe(2);
		const eventHandler = listeners.get(
			"rimecut:headless:export-audio:job-audio-1",
		);
		expect(eventHandler).toBeDefined();

		eventHandler?.({
			requestId: "req-1",
			sessionId: sessionDescriptor.sessionId,
			jobId: "job-audio-1",
			startSample: 1024,
			sampleCount: 2,
			sampleRate: 48_000,
		} satisfies ExportAudioWindowEvent);

		for (let i = 0; i < 20 && rawCalls.length === 0; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		expect(rawCalls).toHaveLength(1);
		expect(rawCalls[0]?.cmd).toBe("headless_complete_export_audio");
		expect(rawCalls[0]?.options).toEqual({
			headers: {
				"x-session-id": sessionDescriptor.sessionId,
				"x-job-id": "job-audio-1",
				"x-request-id": "req-1",
			},
		});
		const sentPacket = rawCalls[0]?.args as Uint8Array;
		expect(sentPacket.byteLength).toBe(20 + 2 * 2 * 4);

		exportResult.resolve({
			jobId: "job-audio-1",
			status: "succeeded",
			output: {
				destination: request.destination,
				mimeType: "video/mp4",
				byteLength: 1024,
				providerId: "org.rimecut.native-apple",
			},
		});

		const finalResult = await pendingResult;
		expect(finalResult.status).toBe("succeeded");
		expect(sourceDisposed).toBe(1);
		expect(listeners.size).toBe(0);
		await session.dispose();
	});

	test("shouldBind supports concrete native provider overrides and non-default native encode backends while respecting web and audioMux=false", async () => {
		const router = featureRegistry.getCodecBackendRouter();
		const bridge = createTauriExportAudioBridge({
			invokeRaw: async <T>(): Promise<T> => undefined as T,
			listen: async () => () => {},
		});
		const makeRequest = (backend?: string): ExportJobRequest => ({
			sessionId: sessionDescriptor.sessionId,
			jobId: "job-audio-should-bind",
			sceneId: "scene-main",
			destination: {
				mediaId: "out",
				kind: "pool",
				locator: "exports/out.mp4",
			},
			startMicroseconds: 0,
			endMicroseconds: 1_000_000,
			encoderConfig: {
				includeAudio: true,
				...(backend ? { backend } : {}),
			},
		});

		const makeNativeBackend = (
			id: string,
			audioMux: boolean,
		): CodecBackendExtension => ({
			id,
			providerId: id,
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => ({
				protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
				protocol: { major: NATIVE_CODEC_PROTOCOL_MAJOR, minor: 2 },
				platform: "windows",
				decode: {
					available: true,
					codecs: ["h264"],
					sourceKinds: ["native-path"],
					gpuInterop: "d3d11",
					dualTrack: true,
				},
				encode: {
					available: true,
					codecs: ["h264"],
					containers: ["mp4"],
					audioMux,
					gpuInput: true,
				},
			}),
			services: {
				media: {} as never,
				texture: {} as never,
				compositor: {} as never,
			},
		});

		const vaapiMux = makeNativeBackend("com.acme.vaapi-audio-codec", true);
		const vaapiNoMux = makeNativeBackend("com.acme.vaapi-no-mux", false);
		router.register(vaapiMux);
		router.register(vaapiNoMux);

		try {
			// Non-default native backend selected with audioMux=true binds by default.
			await router.select("com.acme.vaapi-audio-codec");
			expect(bridge.shouldBind?.(makeRequest())).toBe(true);
			expect(bridge.shouldBind?.(makeRequest("web"))).toBe(false);
			expect(bridge.shouldBind?.(makeRequest("org.rimecut.web-codec"))).toBe(
				false,
			);

			// Explicit concrete native provider and generic "native" overrides bind
			// even when the globally selected codec backend is "web".
			await router.select("web");
			expect(bridge.shouldBind?.(makeRequest())).toBe(false);
			expect(
				bridge.shouldBind?.(makeRequest("com.acme.vaapi-audio-codec")),
			).toBe(true);
			expect(bridge.shouldBind?.(makeRequest("native"))).toBe(true);

			// Selected native backend without audioMux must not bind host audio.
			await router.select("com.acme.vaapi-no-mux");
			expect(bridge.shouldBind?.(makeRequest())).toBe(false);
			expect(bridge.shouldBind?.(makeRequest("native"))).toBe(false);
			expect(bridge.shouldBind?.(makeRequest("com.acme.vaapi-no-mux"))).toBe(
				false,
			);
		} finally {
			if (router.get("web")) {
				await router.select("web");
			}
			await router.unregister("com.acme.vaapi-audio-codec");
			await router.unregister("com.acme.vaapi-no-mux");
		}
	});
});
