import { describe, expect, test } from "bun:test";
import type {
	ExportJobRequest,
	ExportResult,
	MediaSourceDescriptor,
	ProjectDocument,
	SessionDescriptor,
} from "@rimecut/api/headless";
import type { InvokeArgs, InvokeOptions } from "@tauri-apps/api/core";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import {
	createTauriExportFrameBridge,
	NativeExportVideoCache,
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

describe("NativeExportVideoCache", () => {
	test("decodes dual-track full-resolution native GPU textures with pending retry and cleans up on dispose", async () => {
		const rawCalls: Array<{ cmd: string; args?: InvokeArgs }> = [];
		const nativeCalls: Array<{
			plugin: string;
			cmd: string;
			payload: Record<string, unknown>;
		}> = [];
		let frontPendingOnce = true;

		const cache = new NativeExportVideoCache(
			"job-osv-1",
			async <T>(cmd: string, args?: InvokeArgs): Promise<T> => {
				rawCalls.push({ cmd, args });
				return undefined as T;
			},
			(async (
				plugin: string,
				cmd: string,
				payload: Record<string, unknown>,
			) => {
				nativeCalls.push({ plugin, cmd, payload });
				if (cmd === "media_open") {
					return {
						width: 3840,
						height: 3840,
						durationSecs: 10,
						frameRate: 30,
						videoTrackCount: 2,
					};
				}
				if (cmd === "media_decode_frame") {
					const mediaId = String(payload.mediaId);
					expect(payload.exact).toBe(true);
					if (
						!mediaId.includes(":track1") &&
						!mediaId.includes("rear") &&
						frontPendingOnce
					) {
						frontPendingOnce = false;
						throw new Error("native-frame-pending: waiting for DXVA decode");
					}
					const isRear = mediaId.includes("track1") || mediaId.includes("rear");
					return {
						textureId: isRear ? "tex:rear:0" : "tex:front:0",
						timestampSecs: 0.5,
						durationSecs: 1 / 30,
						sampleIndex: 15,
					};
				}
				if (cmd === "media_close") return null;
				throw new Error(`unexpected native command ${cmd}`);
			}) as never,
		);

		const frame = await cache.getExactFrameAt({
			mediaId: "osv-1",
			source: { kind: "native-path", path: "D:/clips/pano.osv" },
			time: 0.5,
			instanceKey: "export-frame:job-osv-1::main/0",
		});

		expect(frame).not.toBeNull();
		expect(frame?.kind).toBe("native-texture");
		if (frame?.kind === "native-texture") {
			expect(frame.textureId).toBe("tex:front:0");
			expect(frame.width).toBe(3840);
			expect(frame.height).toBe(3840);
			expect(frame.pairedRear?.kind).toBe("native-texture");
			if (frame.pairedRear?.kind === "native-texture") {
				expect(frame.pairedRear.textureId).toBe("tex:rear:0");
			}
		}
		// Never calls 400px thumbnail path for export.
		expect(nativeCalls.some((call) => call.cmd === "media_thumbnail")).toBe(
			false,
		);
		expect(rawCalls.some((call) => call.cmd === "media_allow_path")).toBe(true);

		await cache.dispose();
		expect(
			nativeCalls.filter((call) => call.cmd === "media_close").length,
		).toBeGreaterThanOrEqual(2);
		const released = rawCalls
			.filter((call) => call.cmd === "gpu_release_texture")
			.map((call) => (call.args as { id: string }).id);
		expect(released).toContain("tex:front:0");
		expect(released).toContain("tex:rear:0");
	});
});

describe("Tauri export frame bridge", () => {
	test("activates native compositor scope, prepares frames over IPC, and releases export ownership on completion", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const rawCalls: Array<{
			cmd: string;
			args?: InvokeArgs;
			options?: InvokeOptions;
		}> = [];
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

		const bridge = createTauriExportFrameBridge({
			invokeRaw: async <T>(
				cmd: string,
				args?: InvokeArgs,
				options?: InvokeOptions,
			): Promise<T> => {
				rawCalls.push({ cmd, args, options });
				return undefined as T;
			},
			invokeNative: (async () => null) as never,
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
		bridge.shouldBind = (req) => req?.encoderConfig?.backend !== "web";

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
			encoderConfig: { backend: "native", resolutionHeight: 2160 },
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

		const handler = listeners.get("rimecut:headless:export-frame:job-frame-1");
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

		// Global preview compositorHost must NEVER be mutated during native export;
		// the export HostSceneResources targets nativeCompositor explicitly via DI.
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
				providerId: "org.rimecut.native-windows",
			},
		});
		const finalResult = await pending;
		expect(finalResult.status).toBe("succeeded");
		expect(endCount).toBe(1);
		expect(exportActive).toBe(false);
		expect(listeners.size).toBe(0);
		await session.dispose();
	});

	test("NativeExportVideoCache retires inactive clip decoders and GPU textures across cuts before dispose", async () => {
		const rawCalls: Array<{ cmd: string; args?: unknown }> = [];
		const closedMedia: string[] = [];
		let decodeSeq = 0;
		const cache = new NativeExportVideoCache(
			"job-cuts",
			async <T>(cmd: string, args?: InvokeArgs): Promise<T> => {
				rawCalls.push({ cmd, args });
				return undefined as T;
			},
			(async (_plugin: string, cmd: string, payload?: unknown) => {
				if (cmd === "media_open") {
					return {
						width: 3840,
						height: 1920,
						durationSecs: 10,
						frameRate: 30,
						videoTrackCount: 1,
					};
				}
				if (cmd === "media_decode_frame") {
					const req = payload as { mediaId: string; timeSecs: number };
					return {
						textureId: `video:${req.mediaId}:frame:${decodeSeq++}`,
						timestampSecs: req.timeSecs,
						durationSecs: 1 / 30,
						sampleIndex: decodeSeq,
					};
				}
				if (cmd === "media_close") {
					closedMedia.push((payload as { mediaId: string }).mediaId);
					return null;
				}
				throw new Error(`unexpected native command ${cmd}`);
			}) as never,
		);

		// Frame 0 uses clip-a.
		cache.beginFrame();
		const frameA = await cache.getExactFrameAt({
			mediaId: "clip-a",
			source: { kind: "native-path", path: "D:/clips/a.mp4" },
			time: 0,
		});
		expect(frameA?.kind).toBe("native-texture");
		await cache.retireUnusedAfterFrame();
		expect(closedMedia).toEqual([]);

		// Frame 1 cuts to clip-b: clip-a's decoder and texture must retire immediately.
		cache.beginFrame();
		const frameB = await cache.getExactFrameAt({
			mediaId: "clip-b",
			source: { kind: "native-path", path: "D:/clips/b.mp4" },
			time: 0,
		});
		expect(frameB?.kind).toBe("native-texture");
		await cache.retireUnusedAfterFrame();

		expect(closedMedia).toEqual(["export-frame:job-cuts:clip-a"]);
		const releasedBeforeDispose = rawCalls
			.filter((call) => call.cmd === "gpu_release_texture")
			.map((call) => (call.args as { id: string }).id);
		expect(releasedBeforeDispose).toEqual([
			"video:export-frame:job-cuts:clip-a:frame:0",
		]);

		await cache.dispose();
		expect(closedMedia).toEqual([
			"export-frame:job-cuts:clip-a",
			"export-frame:job-cuts:clip-b",
		]);
	});

	test("releases GPU textures strictly before closing native decoders on retire, owner release, and dispose", async () => {
		const order: string[] = [];
		let decodeSeq = 0;

		const cache = new NativeExportVideoCache(
			"job-order",
			(async (cmd: string, args?: Record<string, unknown>) => {
				if (cmd === "gpu_release_texture") {
					order.push(`release:${(args as { id: string }).id}`);
				}
				return null;
			}) as never,
			(async (_pluginId: string, cmd: string, payload?: unknown) => {
				if (cmd === "media_open") {
					return {
						width: 3840,
						height: 3840,
						durationSecs: 10,
						frameRate: 30,
						videoTrackCount: 1,
					};
				}
				if (cmd === "media_decode_frame") {
					const req = payload as { mediaId: string; timeSecs: number };
					return {
						textureId: `video:${req.mediaId}:frame:${decodeSeq++}`,
						timestampSecs: req.timeSecs,
						durationSecs: 1 / 30,
						sampleIndex: decodeSeq,
					};
				}
				if (cmd === "media_close") {
					order.push(`close:${(payload as { mediaId: string }).mediaId}`);
					return null;
				}
				throw new Error(`unexpected native command ${cmd}`);
			}) as never,
		);

		cache.beginFrame();
		await cache.getExactFrameAt({
			mediaId: "clip-a",
			instanceKey: "owner-1",
			source: { kind: "native-path", path: "D:/clips/a.mp4" },
			time: 0,
		});
		await cache.getExactFrameAt({
			mediaId: "clip-b",
			instanceKey: "owner-2",
			source: { kind: "native-path", path: "D:/clips/b.mp4" },
			time: 0,
		});

		// Owner release must drop clip-a's GPU texture before closing its decoder.
		await cache.releaseSourceOwner("owner-1");
		expect(order).toEqual([
			"release:video:export-frame:job-order:clip-a::owner-1:frame:0",
			"close:export-frame:job-order:clip-a::owner-1",
		]);

		// Retire after cut must also release unused GPU textures before closing sessions.
		order.length = 0;
		cache.beginFrame();
		await cache.getExactFrameAt({
			mediaId: "clip-c",
			instanceKey: "owner-3",
			source: { kind: "native-path", path: "D:/clips/c.mp4" },
			time: 0,
		});
		await cache.retireUnusedAfterFrame();
		expect(order).toEqual([
			"release:video:export-frame:job-order:clip-b::owner-2:frame:1",
			"close:export-frame:job-order:clip-b::owner-2",
		]);

		// Dispose must release remaining GPU textures before closing remaining decoders.
		order.length = 0;
		await cache.dispose();
		expect(order).toEqual([
			"release:video:export-frame:job-order:clip-c::owner-3:frame:2",
			"close:export-frame:job-order:clip-c::owner-3",
		]);
	});

	test("NativeExportVideoCache avoids per-frame gpu_release_texture churn when export aliases reuse a stable slot", async () => {
		const rawCalls: Array<{ cmd: string; args?: unknown }> = [];
		const cache = new NativeExportVideoCache(
			"job-stable",
			async <T>(cmd: string, args?: InvokeArgs): Promise<T> => {
				rawCalls.push({ cmd, args });
				return undefined as T;
			},
			(async (_plugin: string, cmd: string, payload?: unknown) => {
				if (cmd === "media_open") {
					return {
						width: 3840,
						height: 3840,
						durationSecs: 10,
						frameRate: 25,
						videoTrackCount: 2,
					};
				}
				if (cmd === "media_decode_frame") {
					const req = payload as { mediaId: string; timeSecs: number };
					return {
						textureId: `video:${req.mediaId}:frame`,
						timestampSecs: req.timeSecs,
						durationSecs: 1 / 25,
						sampleIndex: Math.round(req.timeSecs * 25),
					};
				}
				if (cmd === "media_close") return null;
				throw new Error(`unexpected native command ${cmd}`);
			}) as never,
		);

		for (let frame = 0; frame < 5; frame += 1) {
			cache.beginFrame();
			const decoded = await cache.getExactFrameAt({
				mediaId: "osv-1",
				source: { kind: "native-path", path: "D:/clips/pano.osv" },
				time: frame / 25,
			});
			expect(decoded?.kind).toBe("native-texture");
			await cache.retireUnusedAfterFrame();
		}

		// Zero per-frame texture releases during steady-state export of the same clip.
		expect(
			rawCalls.filter((call) => call.cmd === "gpu_release_texture"),
		).toEqual([]);

		// Disposal still releases both front and rear textures cleanly.
		await cache.dispose();
		const released = rawCalls
			.filter((call) => call.cmd === "gpu_release_texture")
			.map((call) => (call.args as { id: string }).id)
			.sort();
		expect(released).toEqual([
			"video:export-frame:job-stable:osv-1:frame",
			"video:export-frame:job-stable:osv-1:rear:frame",
		]);
	});

	test("NativeExportVideoCache delegates single-IPC exact decode when decodeExactFrame is provided", async () => {
		const hostExactCalls: Array<{ mediaId: string; timeSecs: number }> = [];
		let legacyDecodeCalls = 0;
		const cache = new NativeExportVideoCache(
			"job-single-ipc",
			async <T>(): Promise<T> => undefined as T,
			(async (_plugin: string, cmd: string) => {
				if (cmd === "media_open") {
					return {
						width: 1920,
						height: 1080,
						durationSecs: 4,
						frameRate: 30,
						videoTrackCount: 1,
					};
				}
				if (cmd === "media_decode_frame") {
					legacyDecodeCalls += 1;
				}
				return null;
			}) as never,
			async (mediaId, timeSecs) => {
				hostExactCalls.push({ mediaId, timeSecs });
				return {
					textureId: `video:${mediaId}:0`,
					timestampSecs: timeSecs,
					durationSecs: 1 / 30,
					sampleIndex: 15,
				};
			},
		);

		cache.beginFrame();
		const frame = await cache.getExactFrameAt({
			mediaId: "clip-1",
			source: {
				kind: "content-uri",
				uri: "content://media/external/video/9",
			} as never,
			time: 0.5,
		});
		expect(frame?.kind).toBe("native-texture");
		expect(legacyDecodeCalls).toBe(0);
		expect(hostExactCalls).toEqual([
			{
				mediaId: "export-frame:job-single-ipc:clip-1",
				timeSecs: 0.5,
			},
		]);
		await cache.dispose();
	});
});
