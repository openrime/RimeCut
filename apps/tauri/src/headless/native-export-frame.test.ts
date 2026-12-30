import { describe, expect, test } from "bun:test";
import {
	CODEC_BACKEND_API_VERSION,
	NATIVE_CODEC_PROTOCOL_MAJOR,
	type CodecBackendExtension,
	type CodecExportVideoCacheSession,
	type ProgramPassSubmission,
} from "@rimecut/api";
import type {
	ExportJobRequest,
	ExportResult,
	MediaSourceDescriptor,
	ProjectDocument,
	SessionDescriptor,
} from "@rimecut/api/headless";
import type { InvokeArgs, InvokeOptions } from "@tauri-apps/api/core";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { featureRegistry } from "@/lib/plugins/registry";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import {
	createTauriExportFrameBridge,
	type ExportFrameEvent,
} from "./native-export-frame";
import { TauriHeadlessEngine, type TauriInvoke } from "./tauri-engine";

const scenePayload = {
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

const documentFixture: ProjectDocument = {
	projectId: "frame-export-project",
	schemaVersion: 2,
	revision: { counter: 1, hash: "1".repeat(64) },
	metadata: {
		title: "Native frame bridge export",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "windows", appVersion: "0.5.0" },
	},
	providers: {},
	renderSettings: {
		width: 3840,
		height: 1920,
		background: { type: "color", color: "#000000" },
	},
	timeline: {
		durationMicroseconds: 1_000_000,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48_000,
		channels: 2,
	},
	media: [
		{
			mediaId: "osv-1",
			metadata: {
				name: "pano.osv",
				type: "video",
				width: 3840,
				height: 3840,
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
				},
			},
		},
	],
	scenes: [
		{
			sceneId: "scene-main",
			name: "Main",
			isMain: true,
			payload: scenePayload,
		},
	],
};

const sessionDescriptor: SessionDescriptor = {
	sessionId: "frame-session",
	state: "ready",
	projectId: documentFixture.projectId,
	revision: documentFixture.revision,
	providers: {},
};

function createStubExportVideoCache(
	lifecycle: string[],
): CodecExportVideoCacheSession {
	return {
		beginFrame() {
			lifecycle.push("beginFrame");
		},
		async retireUnusedAfterFrame() {
			lifecycle.push("retireUnusedAfterFrame");
		},
		async getFrameAt() {
			return null;
		},
		async getExactFrameAt() {
			return null;
		},
		hasSecondaryTrack() {
			return false;
		},
		async releaseSourceOwner() {},
		async dispose() {
			lifecycle.push("dispose");
		},
	};
}

describe("Tauri export frame bridge", () => {
	test("activates native compositor scope, consumes provider-supplied export video cache, and releases export ownership on completion", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const rawCalls: Array<{
			cmd: string;
			args?: InvokeArgs;
			options?: InvokeOptions;
		}> = [];
		const cacheLifecycle: string[] = [];
		const exportResult = Promise.withResolvers<ExportResult>();
		let startArgs: Record<string, unknown> | undefined;
		let shadersRegistered = 0;
		let exportActive = false;
		let beginCount = 0;
		let endCount = 0;
		let observedNativeGpuDuringPrepare = false;
		let observedResourceNativeGpu = false;

		const fakeNativeCompositor = {
			nativeGpu: true as const,
			async ensurePluginShadersRegistered() {
				shadersRegistered += 1;
			},
			isFallbackActive() {
				return false;
			},
			isExportActive() {
				return exportActive;
			},
			async beginExport() {
				beginCount += 1;
				exportActive = true;
			},
			endExport() {
				endCount += 1;
				exportActive = false;
			},
			async runProgramPasses() {
				return [];
			},
			async resetProgramResources() {},
			async releaseProgramResources() {},
			async renderIndependent() {
				return null;
			},
			async renderIndependentBitmap() {
				return null;
			},
			releaseIndependentNamespace() {},
		};

		const router = featureRegistry.getCodecBackendRouter();
		const thirdPartyBackend: CodecBackendExtension = {
			id: "com.acme.vaapi-codec",
			providerId: "com.acme.vaapi-codec",
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => ({
				protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
				protocol: { major: NATIVE_CODEC_PROTOCOL_MAJOR, minor: 2 },
				platform: "windows",
				decode: {
					available: true,
					codecs: ["h264", "hevc"],
					sourceKinds: ["native-path"],
					gpuInterop: "d3d11",
					dualTrack: true,
				},
				encode: {
					available: true,
					codecs: ["h264", "hevc"],
					containers: ["mp4"],
					audioMux: true,
					gpuInput: true,
				},
			}),
			services: {
				media: {} as never,
				texture: {} as never,
				compositor: fakeNativeCompositor as never,
				createExportVideoCache: ({ jobId }) => {
					cacheLifecycle.push(`create:${jobId}`);
					return createStubExportVideoCache(cacheLifecycle);
				},
			},
		};
		router.register(thirdPartyBackend);
		await router.selectEncode("com.acme.vaapi-codec");

		try {
			const bridge = createTauriExportFrameBridge({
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
				nativeCompositor: fakeNativeCompositor,
				prepareFrame: async (request, mediaAssets, options) => {
					observedNativeGpuDuringPrepare = compositorHost.nativeGpu;
					observedResourceNativeGpu = options.resources.isNativeGpu;
					expect(request.width).toBe(3840);
					expect(request.height).toBe(1920);
					expect(mediaAssets).toHaveLength(1);
					expect(mediaAssets[0]?.panoramic?.needsStitching).toBe(true);
					return {
						frame: {
							width: request.width,
							height: request.height,
							background: { r: 0, g: 0, b: 0, a: 1 },
							items: [],
						},
						textures: [
							{
								kind: "native-texture",
								id: "source:main/0:video",
								textureId: "video:export-frame:job-1:osv-1:frame:0",
								width: 3840,
								height: 3840,
							},
						],
						diagnostics: [],
						audio: [],
						release: () => {},
					};
				},
			});

			expect(
				bridge.shouldBind?.({
					sessionId: sessionDescriptor.sessionId,
					jobId: "job-web",
					sceneId: "scene-main",
					destination: { mediaId: "o", kind: "pool", locator: "p/o.mp4" },
					startMicroseconds: 0,
					endMicroseconds: 1_000_000,
					encoderConfig: { backend: "web" },
				}),
			).toBe(false);
			expect(
				bridge.shouldBind?.({
					sessionId: sessionDescriptor.sessionId,
					jobId: "job-third-party",
					sceneId: "scene-main",
					destination: { mediaId: "o", kind: "pool", locator: "p/o.mp4" },
					startMicroseconds: 0,
					endMicroseconds: 1_000_000,
					encoderConfig: { backend: "com.acme.vaapi-codec" },
				}),
			).toBe(true);

			const invoke: TauriInvoke = async <T>(
				cmd: string,
				args?: Record<string, unknown>,
			): Promise<T> => {
				if (cmd === "headless_open_session") return sessionDescriptor as T;
				if (cmd === "headless_open_media") return { mediaId: "osv-1" } as T;
				if (cmd === "headless_snapshot") return documentFixture as T;
				if (cmd === "headless_export_start") {
					startArgs = args;
					return "running" as T;
				}
				if (cmd === "headless_export_progress") {
					return {
						jobId: "job-frame-1",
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
				exportFrameBridge: bridge,
			});
			const session = await engine.openSession({ document: documentFixture });
			const source: MediaSourceDescriptor = {
				mediaId: "osv-1",
				kind: "native-path",
				locator: "D:/clips/pano.osv",
				telemetry: { name: "pano.osv", type: "video" },
			};
			await session.openMedia(source);

			const request: ExportJobRequest = {
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-frame-1",
				sceneId: "scene-main",
				destination: {
					mediaId: "out",
					kind: "pool",
					locator: "exports/out.mp4",
				},
				startMicroseconds: 0,
				endMicroseconds: 1_000_000,
				encoderConfig: {
					backend: "com.acme.vaapi-codec",
					resolutionHeight: 2160,
				},
			};

			const job = session.export(request);
			const pending = job.result();
			for (let i = 0; i < 20 && !startArgs; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 0));
			}

			expect(shadersRegistered).toBe(1);
			expect(beginCount).toBe(1);
			expect(exportActive).toBe(true);
			expect(startArgs?.hostFrameBridge).toBe(true);

			const handler = listeners.get(
				"rimecut:headless:export-frame:job-frame-1",
			);
			expect(handler).toBeDefined();
			handler?.({
				requestId: "frame-req-1",
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-frame-1",
				frameIndex: 0,
				ticks: 0,
				ptsUs: 0,
				width: 3840,
				height: 1920,
				positionScale: 1,
			} satisfies ExportFrameEvent);

			for (
				let i = 0;
				i < 30 &&
				!rawCalls.some((call) => call.cmd === "headless_complete_export_frame");
				i += 1
			) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}

			expect(observedNativeGpuDuringPrepare).toBe(false);
			expect(observedResourceNativeGpu).toBe(true);
			expect(compositorHost.nativeGpu).toBe(false);

			const completion = rawCalls.find(
				(call) => call.cmd === "headless_complete_export_frame",
			);
			expect(completion?.args).toMatchObject({
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-frame-1",
				requestId: "frame-req-1",
				frame: {
					frame: { width: 3840, height: 1920, items: [] },
				},
			});

			exportResult.resolve({
				jobId: "job-frame-1",
				status: "succeeded",
				output: {
					destination: request.destination,
					mimeType: "video/mp4",
					byteLength: 4096,
					providerId: "com.acme.vaapi-codec",
				},
			});
			const finalResult = await pending;
			expect(finalResult.status).toBe("succeeded");
			expect(endCount).toBe(1);
			expect(exportActive).toBe(false);
			expect(listeners.size).toBe(0);
			expect(cacheLifecycle).toEqual([
				"create:job-frame-1",
				"beginFrame",
				"retireUnusedAfterFrame",
				"dispose",
			]);
			await session.dispose();
		} finally {
			await router.unregister("com.acme.vaapi-codec");
		}
	});

	test("honors per-job encoderConfig.backend override over a different globally selected codec provider and rejects missing cache services diagnostically", async () => {
		const providerALifecycle: string[] = [];
		const providerBLifecycle: string[] = [];
		const listeners = new Map<string, (payload: unknown) => void>();
		const rawCalls: Array<{
			cmd: string;
			args?: InvokeArgs;
		}> = [];
		const exportResult = Promise.withResolvers<ExportResult>();
		let startArgs: Record<string, unknown> | undefined;
		let exportActive = false;

		const fakeNativeCompositor = {
			nativeGpu: true as const,
			async ensurePluginShadersRegistered() {},
			isFallbackActive() {
				return false;
			},
			isExportActive() {
				return exportActive;
			},
			async beginExport() {
				exportActive = true;
			},
			endExport() {
				exportActive = false;
			},
			async runProgramPasses() {
				return [];
			},
			async resetProgramResources() {},
			async releaseProgramResources() {},
			async renderIndependent() {
				return null;
			},
			async renderIndependentBitmap() {
				return null;
			},
			releaseIndependentNamespace() {},
		};

		const capabilities = () => ({
			protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
			protocol: { major: NATIVE_CODEC_PROTOCOL_MAJOR, minor: 2 },
			platform: "windows" as const,
			decode: {
				available: true,
				codecs: ["h264", "hevc"],
				sourceKinds: ["native-path" as const],
				gpuInterop: "d3d11" as const,
				dualTrack: true,
			},
			encode: {
				available: true,
				codecs: ["h264", "hevc"],
				containers: ["mp4" as const],
				audioMux: true,
				gpuInput: true,
			},
		});

		const router = featureRegistry.getCodecBackendRouter();
		const providerA: CodecBackendExtension = {
			id: "org.rimecut.native-windows",
			providerId: "org.rimecut.native-windows",
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities,
			services: {
				media: {} as never,
				texture: {} as never,
				compositor: fakeNativeCompositor as never,
				createExportVideoCache: ({ jobId }) => {
					providerALifecycle.push(`A:create:${jobId}`);
					return createStubExportVideoCache(providerALifecycle);
				},
			},
		};
		const providerB: CodecBackendExtension = {
			id: "com.acme.vaapi-codec",
			providerId: "com.acme.vaapi-codec",
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities,
			services: {
				media: {} as never,
				texture: {} as never,
				compositor: fakeNativeCompositor as never,
				createExportVideoCache: ({ jobId }) => {
					providerBLifecycle.push(`B:create:${jobId}`);
					return createStubExportVideoCache(providerBLifecycle);
				},
			},
		};
		const providerWithoutExportCache: CodecBackendExtension = {
			id: "com.acme.incomplete-codec",
			providerId: "com.acme.incomplete-codec",
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities,
			services: {
				media: {} as never,
				texture: {} as never,
				compositor: fakeNativeCompositor as never,
			},
		};

		router.register(providerA);
		router.register(providerB);
		router.register(providerWithoutExportCache);
		await router.selectDecode("org.rimecut.native-windows");
		await router.selectEncode("org.rimecut.native-windows");

		try {
			const bridge = createTauriExportFrameBridge({
				invokeRaw: async <T>(cmd: string, args?: InvokeArgs): Promise<T> => {
					rawCalls.push({ cmd, args });
					return undefined as T;
				},
				listen: async (event, handler) => {
					listeners.set(event, (payload) => handler(payload as never));
					return () => {
						listeners.delete(event);
					};
				},
				nativeCompositor: fakeNativeCompositor,
				prepareFrame: async (request) => ({
					frame: {
						width: request.width,
						height: request.height,
						background: { r: 0, g: 0, b: 0, a: 1 },
						items: [],
					},
					textures: [],
					diagnostics: [],
					audio: [],
					release: () => {},
				}),
			});

			// Requesting a provider that omits createExportVideoCache or an
			// unregistered provider must fail diagnostically instead of silently
			// falling back to globally selected Provider A.
			await expect(
				bridge.open({
					sessionId: sessionDescriptor.sessionId,
					jobId: "job-missing-service",
					sceneId: "scene-main",
					backend: "com.acme.incomplete-codec",
					document: documentFixture,
					mediaSources: [],
				}),
			).rejects.toThrow(
				/com\.acme\.incomplete-codec.*does not supply an export video cache session/,
			);
			await expect(
				bridge.open({
					sessionId: sessionDescriptor.sessionId,
					jobId: "job-unregistered",
					sceneId: "scene-main",
					backend: "com.acme.unregistered-codec",
					document: documentFixture,
					mediaSources: [],
				}),
			).rejects.toThrow(
				/Requested native export codec provider "com\.acme\.unregistered-codec" is not registered/,
			);
			expect(providerALifecycle).toEqual([]);

			const invoke: TauriInvoke = async <T>(
				cmd: string,
				args?: Record<string, unknown>,
			): Promise<T> => {
				if (cmd === "headless_open_session") return sessionDescriptor as T;
				if (cmd === "headless_open_media") return { mediaId: "osv-1" } as T;
				if (cmd === "headless_snapshot") return documentFixture as T;
				if (cmd === "headless_export_start") {
					startArgs = args;
					return "running" as T;
				}
				if (cmd === "headless_export_progress") {
					return {
						jobId: "job-override-b",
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
				exportFrameBridge: bridge,
			});
			const session = await engine.openSession({ document: documentFixture });
			await session.openMedia({
				mediaId: "osv-1",
				kind: "native-path",
				locator: "D:/clips/pano.osv",
				telemetry: { name: "pano.osv", type: "video" },
			});

			const request: ExportJobRequest = {
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-override-b",
				sceneId: "scene-main",
				destination: {
					mediaId: "out",
					kind: "pool",
					locator: "exports/out.mp4",
				},
				startMicroseconds: 0,
				endMicroseconds: 1_000_000,
				encoderConfig: {
					backend: "com.acme.vaapi-codec",
					resolutionHeight: 2160,
				},
			};

			const job = session.export(request);
			const pending = job.result();
			for (let i = 0; i < 20 && !startArgs; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 0));
			}

			const handler = listeners.get(
				"rimecut:headless:export-frame:job-override-b",
			);
			expect(handler).toBeDefined();
			handler?.({
				requestId: "frame-req-b",
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-override-b",
				frameIndex: 0,
				ticks: 0,
				ptsUs: 0,
				width: 3840,
				height: 1920,
				positionScale: 1,
			} satisfies ExportFrameEvent);

			for (
				let i = 0;
				i < 30 &&
				!rawCalls.some((call) => call.cmd === "headless_complete_export_frame");
				i += 1
			) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}

			exportResult.resolve({
				jobId: "job-override-b",
				status: "succeeded",
				output: {
					destination: request.destination,
					mimeType: "video/mp4",
					byteLength: 4096,
					providerId: "com.acme.vaapi-codec",
				},
			});
			expect((await pending).status).toBe("succeeded");
			expect(providerALifecycle).toEqual([]);
			expect(providerBLifecycle).toEqual([
				"B:create:job-override-b",
				"beginFrame",
				"retireUnusedAfterFrame",
				"dispose",
			]);
			await session.dispose();
		} finally {
			await router.unregister("com.acme.incomplete-codec");
			await router.unregister("com.acme.vaapi-codec");
			await router.unregister("org.rimecut.native-windows");
		}
	});

	test("resolves generic encoderConfig.backend='native' on a Web-selected document against the installed third-party codec catalog and forwards the resolved providerId to headless_export_start", async () => {
		const thirdPartyLifecycle: string[] = [];
		let capturedStartRequest: ExportJobRequest | undefined;
		const exportResult = Promise.withResolvers<ExportResult>();

		const fakeNativeCompositor = {
			nativeGpu: true as const,
			async ensurePluginShadersRegistered() {},
			isFallbackActive() {
				return false;
			},
			isExportActive() {
				return false;
			},
			async beginExport() {},
			endExport() {},
			async runProgramPasses() {
				return [];
			},
			async resetProgramResources() {},
			async releaseProgramResources() {},
			async renderIndependent() {
				return null;
			},
			async renderIndependentBitmap() {
				return null;
			},
			releaseIndependentNamespace() {},
		};

		const router = featureRegistry.getCodecBackendRouter();
		const webOnlyDoc: ProjectDocument = {
			...documentFixture,
			providers: {
				"runtime.media.codec/v1": {
					providerId: "org.rimecut.web-codec",
					capabilityVersion: "v1",
				},
				"runtime.gpu.device/v1": {
					providerId: "org.rimecut.web-gpu",
					capabilityVersion: "v1",
				},
			},
		};
		const thirdPartyOnly: CodecBackendExtension = {
			id: "com.acme.vaapi-codec",
			providerId: "com.acme.vaapi-codec",
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => ({
				protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
				protocol: { major: NATIVE_CODEC_PROTOCOL_MAJOR, minor: 2 },
				platform: "linux" as const,
				decode: {
					available: true,
					codecs: ["h264"],
					sourceKinds: ["native-path" as const],
					gpuInterop: "none" as const,
					dualTrack: false,
				},
				encode: {
					available: true,
					codecs: ["h264"],
					containers: ["mp4" as const],
					audioMux: true,
					gpuInput: true,
				},
			}),
			services: {
				media: {} as never,
				texture: {} as never,
				compositor: fakeNativeCompositor as never,
				createExportVideoCache: ({ jobId }) => {
					thirdPartyLifecycle.push(`vaapi:create:${jobId}`);
					return createStubExportVideoCache(thirdPartyLifecycle);
				},
			},
		};

		router.register(thirdPartyOnly);
		await router.selectDecode("web");
		await router.selectEncode("web");

		try {
			const bridge = createTauriExportFrameBridge({
				invokeRaw: async <T>(): Promise<T> => undefined as T,
				listen: async () => () => {},
				nativeCompositor: fakeNativeCompositor,
				prepareFrame: async (request) => ({
					frame: {
						width: request.width,
						height: request.height,
						background: { r: 0, g: 0, b: 0, a: 1 },
						items: [],
					},
					textures: [],
					diagnostics: [],
					audio: [],
					release: () => {},
				}),
			});

			const invoke: TauriInvoke = async <T>(
				cmd: string,
				args?: Record<string, unknown>,
			): Promise<T> => {
				if (cmd === "headless_open_session") return sessionDescriptor as T;
				if (cmd === "headless_snapshot") return webOnlyDoc as T;
				if (cmd === "headless_export_start") {
					capturedStartRequest = args?.request as ExportJobRequest;
					return "running" as T;
				}
				if (cmd === "headless_export_progress") {
					return {
						jobId: "job-generic-native-third-party",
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
				exportFrameBridge: bridge,
			});
			const session = await engine.openSession({ document: webOnlyDoc });
			const request: ExportJobRequest = {
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-generic-native-third-party",
				sceneId: "scene-main",
				destination: {
					mediaId: "out",
					kind: "pool",
					locator: "exports/out.mp4",
				},
				startMicroseconds: 0,
				endMicroseconds: 1_000_000,
				encoderConfig: {
					backend: "native",
					resolutionHeight: 1080,
				},
			};

			const job = session.export(request);
			const pending = job.result();
			for (let i = 0; i < 20 && !capturedStartRequest; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 0));
			}

			expect(capturedStartRequest?.encoderConfig?.backend).toBe(
				"com.acme.vaapi-codec",
			);
			exportResult.resolve({
				jobId: "job-generic-native-third-party",
				status: "succeeded",
				output: {
					destination: request.destination,
					mimeType: "video/mp4",
					byteLength: 2048,
					providerId: "com.acme.vaapi-codec",
				},
			});
			expect((await pending).status).toBe("succeeded");
			expect(thirdPartyLifecycle).toEqual([
				"vaapi:create:job-generic-native-third-party",
				"dispose",
			]);
			await session.dispose();
		} finally {
			await router.unregister("com.acme.vaapi-codec");
		}
	});

	test("defers render.framePresented until after Rust feeds the prior frame and forwards its native textures to runProgramPasses", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const events: string[] = [];
		const programSubmissions: Array<{
			submission: ProgramPassSubmission;
			textures: readonly unknown[];
		}> = [];
		const featureId = "native-export-frame-deferred-presented-test";
		const clipDocument: ProjectDocument = {
			...documentFixture,
			scenes: [
				{
					sceneId: "scene-main",
					name: "Main",
					isMain: true,
					payload: {
						tracks: {
							main: {
								id: "main-track",
								name: "Main",
								type: "video",
								elements: [
									{
										id: "clip-1",
										name: "Clip 1",
										type: "video",
										mediaId: "osv-1",
										startTime: 0,
										duration: 2 * TICKS_PER_SECOND,
										trimStart: 0,
										trimEnd: 0,
										params: {},
									},
								],
								isMain: true,
								muted: false,
								hidden: false,
							},
							overlay: [],
							audio: [],
						},
					},
				},
			],
		};

		const fakeNativeCompositor = {
			nativeGpu: true as const,
			async ensurePluginShadersRegistered() {},
			isFallbackActive() {
				return false;
			},
			isExportActive() {
				return false;
			},
			async beginExport() {},
			endExport() {},
			async runProgramPasses(
				submission: ProgramPassSubmission,
				textures: readonly unknown[] = [],
			) {
				programSubmissions.push({ submission, textures });
				return [];
			},
			async resetProgramResources() {},
			async releaseProgramResources() {},
			async renderIndependent() {
				return null;
			},
			async renderIndependentBitmap() {
				return null;
			},
			releaseIndependentNamespace() {},
		};

		const videoCache: CodecExportVideoCacheSession = {
			beginFrame() {
				events.push("beginFrame");
			},
			async retireUnusedAfterFrame() {
				events.push("retireUnusedAfterFrame");
			},
			async getFrameAt() {
				return null;
			},
			async getExactFrameAt({ time }) {
				events.push(`decode:${time.toFixed(3)}`);
				return {
					kind: "native-texture",
					textureId: `video:export-frame:job-defer:osv-1:frame:${Math.round(time * 30)}`,
					width: 3840,
					height: 1920,
					timestamp: time,
				};
			},
			hasSecondaryTrack() {
				return false;
			},
			async releaseSourceOwner() {},
			async dispose() {
				events.push("cache-dispose");
			},
		};

		injectionDispatcher.register({
			featureId,
			point: "render.framePresented",
			handle: async (ctx) => {
				events.push(`presented:${ctx.sourcePtsUs}:${ctx.presented}`);
				if (ctx.presented) {
					await ctx.submitPasses?.([
						{ shader: "finalize-state", op: "readback" },
					]);
				}
			},
		});

		try {
			const bridge = createTauriExportFrameBridge({
				invokeRaw: async <T>(cmd: string, args?: InvokeArgs): Promise<T> => {
					if (cmd === "headless_complete_export_frame") {
						const record = args as { requestId: string; error?: string };
						expect(record.error).toBeUndefined();
						events.push(`complete:${record.requestId}`);
					}
					return undefined as T;
				},
				listen: async (event, handler) => {
					listeners.set(event, (payload) => handler(payload as never));
					return () => {
						listeners.delete(event);
					};
				},
				nativeCompositor: fakeNativeCompositor,
				createVideoCache: () => videoCache,
			});

			const lease = await bridge.open({
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-defer",
				sceneId: "scene-main",
				backend: "org.rimecut.native-windows",
				document: clipDocument,
				mediaSources: [
					{
						mediaId: "osv-1",
						kind: "native-path",
						locator: "D:/clips/pano.osv",
						telemetry: { name: "pano.osv", type: "video" },
					},
				],
			});

			const handler = listeners.get("rimecut:headless:export-frame:job-defer");
			expect(handler).toBeDefined();

			handler?.({
				requestId: "req-0",
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-defer",
				frameIndex: 0,
				ticks: 0,
				ptsUs: 0,
				width: 3840,
				height: 1920,
				positionScale: 1,
			} satisfies ExportFrameEvent);

			for (let i = 0; i < 40 && !events.includes("complete:req-0"); i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}

			// Frame 0 has completed to Rust (so Rust can run `feed(0)`), and
			// `render.framePresented` MUST NOT have fired ahead of `feed(0)`.
			expect(events).toEqual([
				"beginFrame",
				"decode:0.000",
				"retireUnusedAfterFrame",
				"complete:req-0",
			]);
			expect(programSubmissions).toHaveLength(0);

			// Once Rust finishes `feed(0)` and requests frame 1, frame 0's
			// presented feedback runs BEFORE frame 1 decodes or overwrites
			// native textures, forwarding frame 0's native-texture descriptors.
			handler?.({
				requestId: "req-1",
				sessionId: sessionDescriptor.sessionId,
				jobId: "job-defer",
				frameIndex: 1,
				ticks: Math.round(TICKS_PER_SECOND / 30),
				ptsUs: 33_333,
				width: 3840,
				height: 1920,
				positionScale: 1,
			} satisfies ExportFrameEvent);

			for (let i = 0; i < 40 && !events.includes("complete:req-1"); i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}

			expect(events).toEqual([
				"beginFrame",
				"decode:0.000",
				"retireUnusedAfterFrame",
				"complete:req-0",
				"presented:0:true",
				"beginFrame",
				"decode:0.033",
				"retireUnusedAfterFrame",
				"complete:req-1",
			]);
			expect(programSubmissions).toHaveLength(1);
			expect(programSubmissions[0]?.textures).toEqual([
				expect.objectContaining({
					kind: "native-texture",
					textureId: "video:export-frame:job-defer:osv-1:frame:0",
				}),
			]);

			// Disposing the job settles the trailing frame with presented=false
			// before tearing down the video cache.
			await lease.dispose();
			expect(events).toEqual([
				"beginFrame",
				"decode:0.000",
				"retireUnusedAfterFrame",
				"complete:req-0",
				"presented:0:true",
				"beginFrame",
				"decode:0.033",
				"retireUnusedAfterFrame",
				"complete:req-1",
				"presented:33333:false",
				"cache-dispose",
			]);
		} finally {
			injectionDispatcher.unregisterFeature(featureId);
		}
	});
});
