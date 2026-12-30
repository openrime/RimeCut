import { isWorkerSurfaceSession } from "@/lib/headless/worker-surface-session";
import { afterEach, test, expect, spyOn } from "bun:test";
import { createWorkerExportJob } from "./worker-exporter";
import {
	createHeadlessWorkerHandler,
	createWorkerHeadlessEngine,
	isWorkerTrackingSession,
	type HeadlessWorkerScope,
	type WorkerSurfaceSession,
} from "./worker-adapter";
import type {
	HeadlessEngine,
	ProjectCommand,
	SessionEvent,
} from "@rimecut/api/headless";
import {
	createInMemoryEngine,
	type ProjectDocument,
} from "@rimecut/api/headless/host";
import {
	sceneWithTracks,
	textElement,
	textTrack,
	videoElement,
} from "@/test-utils/factories";
import {
	compositionSampler,
	decodingSampler,
} from "@/lib/status-bar/raf-sampler";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { WorkerMediaSource } from "./worker-media-source";
import { videoCache } from "@/services/video-cache/service";
import { loadGaugeChannels, peekGaugeChannels } from "@/lib/gauge/data-service";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import type { RenderPrepareContext } from "@rimecut/api";
import {
	clearPanoramaRuntimeTelemetry,
	getPanoramaRuntimeTelemetrySnapshot,
	PANORAMA_OUTPUT_CAMERA_CONTRACT,
	type PanoramaStitchProvider,
	type PanoramaStitchRuntime,
} from "@rimecut/panorama-contract";
import { mediaAssetToRenderSourceDescriptor } from "./media-source-adapter";
import { directPanoramaStitchProvider } from "@rimecut/provider-panorama-direct";

afterEach(() => {
	decodingSampler.reset();
	compositionSampler.reset();
	compositorHost.reset();
	clearPanoramaRuntimeTelemetry();
});

const document: ProjectDocument = {
	projectId: "worker",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "worker",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
	scenes: [],
	renderSettings: {
		width: 16,
		height: 16,
		background: { type: "color", color: "#000000" },
	},
};

const cleanupScene = sceneWithTracks({
	mainElements: [videoElement({ mediaId: "media-cleanup" })],
});
const cleanupDocument: ProjectDocument = {
	...document,
	scenes: [
		{
			sceneId: cleanupScene.id,
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: "0".repeat(64),
			payload: cleanupScene as unknown as Readonly<Record<string, unknown>>,
		},
	],
};

test("Worker presentation finalizes the prepared surface's provider and awaits its readbacks", async () => {
	const prepared: string[] = [];
	const finalized: string[] = [];
	const readback = Promise.withResolvers<readonly []>();
	const runtime: PanoramaStitchRuntime = {
		stitchModes: ["opflow", "nn-features"],
		isAvailable: () => true,
		async dispose() {},
		async prepareFrame(ctx) {
			prepared.push(`${ctx.surfaceId}:${ctx.requestedStitchMode}`);
		},
		async onFramePresented(ctx) {
			if (!ctx.presented) return;
			await ctx.submitPasses?.([
				{
					shader: "finalize-test",
					packedParams: [],
					packedCalibration: [],
					captureOnly: true,
				},
			]);
			finalized.push(`${ctx.surfaceId}:${ctx.requestedStitchMode}`);
		},
	};
	const dispose = createHeadlessWorkerHandler(
		{ onmessage: null, postMessage() {} },
		createInMemoryEngine(),
		{
			panoramaProviderModule: {
				modes: new Map([
					["opflow", { provider: directPanoramaStitchProvider, runtime }],
					["nn-features", { provider: directPanoramaStitchProvider, runtime }],
				]),
				providers: [directPanoramaStitchProvider],
				shaders: [],
				async initializeRuntimes() {},
				async resetRuntimes() {},
				async dispose() {},
			},
		},
	);
	try {
		const prepare: RenderPrepareContext = {
			instanceKey: "clip",
			sourceInstanceKey: "preview|clip",
			surfaceId: "preview",
			mediaAsset: {
				id: "dual",
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
					sourceDevice: "dji",
					trackCount: 2,
				},
			},
			params: { "panorama.stitchMode": "nn-features" },
			localTime: 0,
			elementLocalTime: 0,
			sourceTextureId: "front",
			sourcePtsUs: 1_000,
			sourceWidth: 3840,
			sourceHeight: 3840,
			outputWidth: 3840,
			outputHeight: 1920,
			frameIndex: 1,
		};
		await injectionDispatcher.dispatchAsync("render.prepareFrame", prepare);
		await injectionDispatcher.dispatchAsync("render.prepareFrame", {
			...prepare,
			surfaceId: "export",
			params: { "panorama.stitchMode": "opflow" },
		});
		expect(prepared).toEqual(["preview:nn-features", "export:opflow"]);
		let submitted = 0;
		const feedback = {
			instanceKey: "clip",
			surfaceId: "preview",
			mediaAsset: prepare.mediaAsset,
			// Feedback routes by the prepared mode, even if authored params changed.
			params: { "panorama.stitchMode": "direct" },
			frameIndex: 1,
			sourcePtsUs: 1_000,
			presented: true,
			submitPasses: async () => {
				submitted += 1;
				return readback.promise;
			},
		};
		const presenting = injectionDispatcher.dispatchAsync(
			"render.framePresented",
			feedback,
		);
		await Promise.resolve();
		expect(submitted).toBe(1);
		expect(finalized).toEqual([]);
		readback.resolve([]);
		await presenting;
		await injectionDispatcher.dispatchAsync("render.framePresented", {
			...feedback,
			surfaceId: "export",
		});
		expect(finalized).toEqual(["preview:nn-features", "export:opflow"]);
		await injectionDispatcher.dispatchAsync("render.framePresented", {
			...feedback,
			presented: false,
		});
		expect(submitted).toBe(2);
		await injectionDispatcher.dispatchAsync("render.surfaceDispose", {
			surfaceId: "preview",
		});
		await injectionDispatcher.dispatchAsync("render.framePresented", feedback);
		expect(submitted).toBe(2);
	} finally {
		readback.resolve([]);
		dispose();
	}
});

test("worker protocol returns structured session data without pixel payloads", async () => {
	const responses: unknown[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	createHeadlessWorkerHandler(scope, createInMemoryEngine());
	scope.onmessage?.({
		data: { id: 1, method: "openSession", payload: { document } },
	} as MessageEvent);
	await Promise.resolve();
	await Promise.resolve();

	expect(responses).toHaveLength(1);
	const response = responses[0] as {
		ok: boolean;
		value: { sessionId: string };
	};
	expect(response.ok).toBe(true);
	expect(response.value.sessionId).toBeString();
});

test("metadata updates reach worker media without reopening sources or changing decoder identity", async () => {
	let receive: Worker["onmessage"] = null;
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			queueMicrotask(() =>
				receive?.call(worker, { data: message } as MessageEvent),
			);
		},
	};
	const worker = {
		get onmessage() {
			return receive;
		},
		set onmessage(value: Worker["onmessage"]) {
			receive = value;
		},
		onerror: null,
		onmessageerror: null,
		postMessage(message: unknown) {
			const data = structuredClone(message);
			queueMicrotask(() => {
				void scope.onmessage?.({ data } as MessageEvent);
			});
		},
	} as unknown as Worker;
	const sources = spyOn(WorkerMediaSource.prototype, "set");
	const cleanup = createHeadlessWorkerHandler(scope, createInMemoryEngine());
	const engine = await createWorkerHeadlessEngine(worker);
	const session = await engine.openSession({ document });
	try {
		await expect(
			session.updateMediaMetadata("missing", { telemetryStatus: "ready" }),
		).rejects.toMatchObject({ code: "media-source-unreadable" });
		await session.openMedia({
			mediaId: "metadata-only",
			kind: "native-path",
			locator: "C:/clip.mp4",
			telemetry: {
				name: "clip.mp4",
				telemetryStatus: "pending",
				gyro: { hasImu: false },
			},
		});
		const original = sources.mock.calls.at(-1)?.[0];
		if (!original) throw new Error("Worker media source was not registered");
		await loadGaugeChannels({
			assetId: original.id,
			lookupStores: async (store) =>
				store === "gps"
					? [{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 7 }]
					: null,
		});
		await session.updateMediaMetadata(original.id, {
			telemetryStatus: "ready",
			gyro: { hasImu: true },
			source: { kind: "native-path", path: "wrong.mp4" },
		});
		const ready = sources.mock.calls.at(-1)?.[0];
		if (!ready) throw new Error("Worker media source was not updated");
		expect(ready).toMatchObject({
			telemetryStatus: "ready",
			gyro: { hasImu: true },
		});
		expect(ready.source).toBe(original.source);
		expect(peekGaugeChannels({ assetId: original.id })).toBeNull();
		await session.updateMediaMetadata(original.id, {
			telemetryStatus: "failed",
			gyro: null,
			gps: null,
		});
		expect(sources.mock.calls.at(-1)?.[0]).toMatchObject({
			telemetryStatus: "failed",
			gyro: null,
			gps: null,
		});
		await expect(
			session.openMedia({
				mediaId: original.id,
				kind: "native-path",
				locator: "C:/clip.mp4",
			}),
		).rejects.toMatchObject({ code: "media-source-unreadable" });
		await session.closeMedia(original.id);
		await expect(
			session.updateMediaMetadata(original.id, {}),
		).rejects.toMatchObject({ code: "media-source-unreadable" });
	} finally {
		await session.dispose();
		await cleanup();
		sources.mockRestore();
	}
});

test("scope completion never gates Worker preview and detached surfaces drain owned work", async () => {
	const responses: unknown[] = [];
	const events: string[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	const provider = {} as never;
	const capture = Promise.withResolvers<ImageBitmap | null>();
	const bitmap: ImageBitmap = { width: 960, height: 320, close() {} };
	const engine = createInMemoryEngine();
	createHeadlessWorkerHandler(scope, engine, {
		createCompositor: async () => ({
			initialize: async () => undefined,
			provider: () => provider,
			dispose: async () => {
				events.push("dispose");
			},
			render: async () => true,
			captureScopes: () => {
				events.push("capture");
				return capture.promise;
			},
			releaseScopes: async () => {
				events.push("release");
			},
		}),
	});

	const send = async (id: number, method: string, payload: unknown) => {
		const start = responses.length;
		await scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
		return responses.slice(start).at(-1) as { ok: boolean; value?: unknown };
	};
	const emptyScene = sceneWithTracks({ mainElements: [] });
	const seed: ProjectDocument = {
		...cleanupDocument,
		scenes: [
			{
				...cleanupDocument.scenes[0],
				sceneId: emptyScene.id,
				payload: emptyScene as never,
			},
		],
	};
	const opened = await send(1, "openSession", { document: seed });
	const sessionId = (opened.value as { sessionId: string }).sessionId;
	const surface = {
		surfaceId: "preview",
		kind: "offscreen-canvas",
		width: 16,
		height: 16,
		version: 1,
	};

	await send(2, "attachSurface", {
		sessionId,
		surface,
		canvas: {} as OffscreenCanvas,
	});
	const renderRequest = {
		sessionId,
		surfaceId: "preview",
		sceneId: emptyScene.id,
		timeMicroseconds: 0,
		width: 16,
		height: 16,
		sources: [],
	};
	const configured = await send(3, "configureScopes", {
		sessionId,
		surfaceId: "preview",
		enabled: true,
		generation: 1,
		kindsMask: 7,
	});
	expect(configured.ok).toBe(true);
	// The capture remains pending, but rendering must acknowledge presentation.
	const sampled = await send(4, "render", {
		...renderRequest,
		scopeRevision: 1,
	});
	expect(sampled).toMatchObject({ ok: true });
	expect(sampled.value).not.toHaveProperty("scopeSample");
	expect(events).toContain("capture");
	capture.resolve(bitmap);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(responses).toContainEqual(
		expect.objectContaining({
			kind: "scope-frame",
			sessionId,
			surfaceId: "preview",
			generation: 1,
			bitmap,
		}),
	);
	const closed = await send(5, "configureScopes", {
		sessionId,
		surfaceId: "preview",
		enabled: false,
		generation: 2,
		kindsMask: 0,
	});
	expect(closed.ok).toBe(true);
	await send(6, "detachSurface", { sessionId, surfaceId: "preview" });
	await send(7, "attachSurface", {
		sessionId,
		surface,
		canvas: {} as OffscreenCanvas,
	});
	await send(8, "dispose", sessionId);

	expect(events.filter((event) => event === "capture")).toHaveLength(1);
	expect(events).toContain("release");
	expect(events.filter((event) => event === "dispose")).toHaveLength(2);
});

test("panorama sphere bitmap completion never gates Worker preview render", async () => {
	const responses: unknown[] = [];
	const events: string[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	const spherePending = Promise.withResolvers<ImageBitmap | null>();
	class FakeImageBitmap implements ImageBitmap {
		readonly width = 192;
		readonly height = 192;
		closed = false;
		close(): void {
			this.closed = true;
		}
	}
	const originalImageBitmap = Object.getOwnPropertyDescriptor(
		globalThis,
		"ImageBitmap",
	);
	Object.defineProperty(globalThis, "ImageBitmap", {
		configurable: true,
		value: FakeImageBitmap,
	});
	const sampleSpy = spyOn(videoCache, "getFrameAt").mockResolvedValue({
		kind: "video-frame",
		source: {
			displayWidth: 2048,
			displayHeight: 1024,
			timestamp: 0,
			close() {},
		} as VideoFrame,
		width: 2048,
		height: 1024,
		timestamp: 0,
		duration: 1 / 30,
	});
	try {
		const bitmap = new FakeImageBitmap();
		const provider = {
			renderIndependentBitmap: () => {
				events.push("sphere:submit");
				return spherePending.promise;
			},
			releaseIndependentNamespace: (ns: string) => {
				if (ns.startsWith("sphere-")) {
					events.push(`sphere:release-ns:${ns}`);
				}
			},
			releaseProgramResources: async (ns: string) => {
				if (ns.startsWith("sphere-")) {
					events.push(`sphere:release-prog:${ns}`);
				}
			},
		} as never;
		const testDirectProvider: PanoramaStitchProvider = {
			outputCameraContract: PANORAMA_OUTPUT_CAMERA_CONTRACT,
			id: "test-direct",
			label: "Test Direct",
			stitchModes: ["direct"],
			createCalibration: () => ({
				kind: "equirectangular",
				packed: [],
			}),
			registerShaders: () => [],
			buildStitchPasses: (projection) => [
				{
					shader: "test-panorama-direct",
					packedParams: [projection.fov],
					packedCalibration: [],
				},
			],
			buildRenderFrame: (frame) => ({
				passes: [
					{
						shader: "test-panorama-direct",
						packedParams: [frame.projection.fov],
						packedCalibration: [],
					},
				],
			}),
		};
		const engine = createInMemoryEngine();
		const cleanup = createHeadlessWorkerHandler(scope, engine, {
			panoramaProviderModule: {
				modes: new Map([
					["direct", { provider: testDirectProvider, runtime: null }],
				]),
				providers: [testDirectProvider],
				shaders: [],
				initializeRuntimes: async () => undefined,
				resetRuntimes: async () => undefined,
				dispose: async () => undefined,
			},
			createCompositor: async () => ({
				initialize: async () => undefined,
				provider: () => provider,
				dispose: async () => {
					events.push("dispose");
				},
				render: async () => {
					events.push("preview:render");
					return true;
				},
			}),
		});
		try {
			const send = async (id: number, method: string, payload: unknown) => {
				const start = responses.length;
				await scope.onmessage?.({
					data: { id, method, payload },
				} as MessageEvent);
				return responses
					.slice(start)
					.find(
						(entry) =>
							typeof entry === "object" &&
							entry !== null &&
							"kind" in entry &&
							entry.kind === "response",
					) as { ok: boolean; value?: unknown };
			};
			const panoElement = videoElement({
				id: "pano-clip",
				mediaId: "pano-media",
				params: {
					"panorama.mode": "little-planet",
					"panorama.fov": 110,
					"panorama.distortion": 0.5,
					"panorama.pan": 0,
					"panorama.tilt": 0,
					"panorama.roll": 0,
				},
			});
			const panoScene = sceneWithTracks({ mainElements: [panoElement] });
			const seed: ProjectDocument = {
				...cleanupDocument,
				scenes: [
					{
						...cleanupDocument.scenes[0],
						sceneId: panoScene.id,
						payload: panoScene as never,
					},
				],
			};
			const panoSource = {
				mediaId: "pano-media",
				kind: "native-path" as const,
				locator: "/tmp/pano.mp4",
				telemetry: {
					type: "video",
					width: 2048,
					height: 1024,
					panoramic: {
						projection: "equirectangular",
						needsStitching: false,
					},
				},
			};
			const opened = await send(1, "openSession", { document: seed });
			const sessionId = (opened.value as { sessionId: string }).sessionId;
			await send(2, "openMedia", { sessionId, source: panoSource });
			await send(3, "attachSurface", {
				sessionId,
				surface: {
					surfaceId: "preview",
					kind: "offscreen-canvas",
					width: 320,
					height: 180,
					version: 1,
				},
				canvas: {} as OffscreenCanvas,
			});
			const sphereRequest = {
				trackId: panoScene.tracks.main.id,
				elementId: "pano-clip",
				mediaId: "pano-media",
				namespace: "sphere-inspector:1:",
				width: 192,
				height: 192,
			};
			// `spherePending` is intentionally unresolved here: `render` must still
			// resolve immediately after synchronous GPU submission without stalling.
			const rendered = await send(4, "render", {
				sessionId,
				surfaceId: "preview",
				sceneId: panoScene.id,
				timeMicroseconds: 0,
				width: 320,
				height: 180,
				sources: [panoSource],
				panoramaSphere: sphereRequest,
			});
			expect(rendered).toMatchObject({ ok: true });
			expect(rendered.value).not.toHaveProperty("panoramaSphere");
			expect(events).toEqual(["preview:render", "sphere:submit"]);
			expect(
				responses.some(
					(entry) =>
						typeof entry === "object" &&
						entry !== null &&
						"kind" in entry &&
						entry.kind === "panorama-sphere-frame",
				),
			).toBe(false);

			spherePending.resolve(bitmap);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(responses).toContainEqual(
				expect.objectContaining({
					kind: "panorama-sphere-frame",
					sessionId,
					surfaceId: "preview",
					request: sphereRequest,
					result: { bitmap, fov: 110 },
				}),
			);
			await send(5, "dispose", sessionId);
		} finally {
			await cleanup();
		}
	} finally {
		sampleSpy.mockRestore();
		if (originalImageBitmap) {
			Object.defineProperty(globalThis, "ImageBitmap", originalImageBitmap);
		} else {
			Reflect.deleteProperty(globalThis, "ImageBitmap");
		}
	}
});

test("failed worker GPU initialization disposes the partial compositor and detaches the engine surface", async () => {
	const responses: unknown[] = [];
	const events: string[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	const engine = createInMemoryEngine();
	const openSession = engine.openSession.bind(engine);
	engine.openSession = async (options) => {
		const session = await openSession(options);
		const detachSurface = session.detachSurface.bind(session);
		session.detachSurface = async (surfaceId) => {
			events.push(`detach:${surfaceId}`);
			await detachSurface(surfaceId);
		};
		return session;
	};
	createHeadlessWorkerHandler(scope, engine, {
		createCompositor: async () => ({
			initialize: async () => {
				throw new Error("No WebGPU adapter is available");
			},
			provider: () => {
				throw new Error("partial compositor must not be installed");
			},
			dispose: async () => {
				events.push("dispose");
			},
			render: async () => true,
		}),
	});
	const send = async (id: number, method: string, payload: unknown) => {
		await scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
		return responses.at(-1) as {
			ok: boolean;
			value?: unknown;
			error?: { message: string };
		};
	};
	const opened = await send(1, "openSession", { document });
	if (
		!opened.value ||
		typeof opened.value !== "object" ||
		!("sessionId" in opened.value) ||
		typeof opened.value.sessionId !== "string"
	)
		throw new Error("Worker session did not open");
	const sessionId = opened.value.sessionId;
	const attached = await send(2, "attachSurface", {
		sessionId,
		surface: {
			surfaceId: "preview",
			kind: "offscreen-canvas",
			width: 16,
			height: 16,
			version: 1,
		},
		canvas: {} as OffscreenCanvas,
	});
	expect(attached.ok).toBe(false);
	expect(attached.error?.message).toContain("No WebGPU adapter is available");
	expect(events).toEqual(["dispose", "detach:preview"]);
	const started = await send(4, "thumbnailStart", {
		sessionId,
		request: {
			asset: {
				id: "bad-source",
				name: "empty.mp4",
				type: "video",
				source: { kind: "file", file: new File([], "empty.mp4") },
				size: 0,
				lastModified: 1,
				duration: 1,
				width: 16,
				height: 16,
			},
			targetFrameCount: 1,
			frameHeight: 16,
		},
	});
	expect(started.ok).toBe(true);
	const planned = await send(5, "thumbnailNext", {
		sessionId,
		jobId: started.value,
	});
	expect(planned.value).toEqual({
		type: "plan",
		plan: {
			frameCount: 1,
			frameWidthPx: 16,
			frameAspectRatio: 1,
			sourceDurationSec: 1,
		},
	});
	await send(3, "dispose", sessionId);
	expect(events).toEqual(["dispose", "detach:preview"]);
});

test("worker replaces an attached compositor only after disposing the previous one", async () => {
	const responses: unknown[] = [];
	const events: string[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	let compositorNumber = 0;
	const engine = createInMemoryEngine();
	createHeadlessWorkerHandler(scope, engine, {
		createCompositor: async () => {
			const id = ++compositorNumber;
			return {
				initialize: async () => undefined,
				provider: () => ({}) as never,
				dispose: async () => {
					events.push(`dispose:${id}`);
				},
				render: async () => true,
			};
		},
	});
	const send = async (id: number, method: string, payload: unknown) => {
		await scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
	};
	await send(1, "openSession", { document });
	const sessionId = (responses[0] as { value: { sessionId: string } }).value
		.sessionId;
	const surface = {
		surfaceId: "preview",
		kind: "offscreen-canvas",
		width: 16,
		height: 16,
		version: 1,
	};
	await send(2, "attachSurface", {
		sessionId,
		surface,
		canvas: {} as OffscreenCanvas,
	});
	await send(3, "attachSurface", {
		sessionId,
		surface,
		canvas: {} as OffscreenCanvas,
	});

	expect(events).toEqual(["dispose:1"]);
});

test("worker removes a session even when compositor disposal fails", async () => {
	const responses: unknown[] = [];
	const events: string[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	const engine = createInMemoryEngine();
	createHeadlessWorkerHandler(scope, engine, {
		createCompositor: async () => ({
			initialize: async () => undefined,
			provider: () => ({}) as never,
			dispose: async () => {
				events.push("compositor:dispose");
				throw new Error("compositor release failed");
			},
			render: async () => true,
		}),
	});
	const send = async (id: number, method: string, payload: unknown) => {
		const start = responses.length;
		await scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
		return responses.slice(start).at(-1) as { ok: boolean; error?: unknown };
	};
	await send(1, "openSession", { document });
	const sessionId = (responses[0] as { value: { sessionId: string } }).value
		.sessionId;
	const surface = {
		surfaceId: "preview",
		kind: "offscreen-canvas",
		width: 16,
		height: 16,
		version: 1,
	};
	await send(2, "attachSurface", {
		sessionId,
		surface,
		canvas: {} as OffscreenCanvas,
	});
	const disposeResponse = await send(3, "dispose", sessionId);
	const snapshotResponse = await send(4, "snapshot", sessionId);

	expect(events).toEqual(["compositor:dispose"]);
	expect(disposeResponse.ok).toBe(false);
	expect(String(disposeResponse.error)).toContain("compositor release failed");
	expect(snapshotResponse.ok).toBe(false);
	expect(String(snapshotResponse.error)).toContain("session not found");
});

test("worker restores the surviving compositor after detaching the active one", async () => {
	const responses: unknown[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	let compositorNumber = 0;
	const surfaces: OffscreenCanvas[] = [];
	createHeadlessWorkerHandler(scope, createInMemoryEngine(), {
		createCompositor: async () => {
			const surface = {
				width: ++compositorNumber,
				height: 1,
			} as OffscreenCanvas;
			surfaces.push(surface);
			return {
				initialize: async () => undefined,
				provider: () => ({ getSurfaceCanvas: () => surface }) as never,
				dispose: async () => undefined,
				render: async () => true,
			};
		},
	});
	const send = async (id: number, method: string, payload: unknown) => {
		await scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
	};
	await send(1, "openSession", { document });
	const opened = responses[0];
	if (
		!opened ||
		typeof opened !== "object" ||
		!("value" in opened) ||
		!opened.value ||
		typeof opened.value !== "object" ||
		!("sessionId" in opened.value) ||
		typeof opened.value.sessionId !== "string"
	) {
		throw new Error("openSession response is malformed");
	}
	const sessionId = opened.value.sessionId;
	for (const surfaceId of ["first", "second"]) {
		await send(compositorNumber + 2, "attachSurface", {
			sessionId,
			surface: {
				surfaceId,
				kind: "offscreen-canvas",
				width: 16,
				height: 16,
				version: 1,
			},
			canvas: {} as OffscreenCanvas,
		});
	}
	await send(4, "detachSurface", { sessionId, surfaceId: "second" });
	const { compositorHost } = await import(
		"@/services/renderer/compositor/compositor-host"
	);

	expect(compositorHost.getSurfaceCanvas()).toBe(surfaces[0]);
	expect(surfaces).toHaveLength(2);
});

test("worker handler clears session media when the session is disposed", async () => {
	const responses: unknown[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	const session = {
		describe: () => ({
			sessionId: "session-cleanup",
			state: "ready",
			projectId: document.projectId,
			revision: document.revision,
			providers: {},
		}),
		subscribe: () => ({ unsubscribe: () => undefined }),
		snapshot: async () => cleanupDocument,
		render: async (payload: { renderPayload?: unknown }) => ({
			renderPayload: payload.renderPayload,
		}),
		openMedia: async () => ({ mediaId: "media-cleanup" }),
		dispose: async () => undefined,
	} as never;
	const engine = {
		apiVersion: "0.4.0",
		listCapabilities: () => [],
		openSession: async () => session,
		listSessions: () => [],
	} as never;
	createHeadlessWorkerHandler(scope, engine);

	await scope.onmessage?.({
		data: {
			id: 1,
			method: "openSession",
			payload: { document: cleanupDocument },
		},
	} as MessageEvent);
	await scope.onmessage?.({
		data: {
			id: 2,
			method: "openMedia",
			payload: {
				sessionId: "session-cleanup",
				source: {
					mediaId: "media-cleanup",
					kind: "native-path",
					locator: "media-cleanup",
					telemetry: { name: "cleanup.mp4" },
				},
			},
		},
	} as MessageEvent);
	await scope.onmessage?.({
		data: { id: 3, method: "dispose", payload: "session-cleanup" },
	} as MessageEvent);

	const renderResponsesBeforeReopen = responses.length;
	await scope.onmessage?.({
		data: {
			id: 4,
			method: "openSession",
			payload: { document: cleanupDocument },
		},
	} as MessageEvent);
	await scope.onmessage?.({
		data: {
			id: 5,
			method: "render",
			payload: {
				sessionId: "session-cleanup",
				surfaceId: "preview",
				sceneId: cleanupScene.id,
				timeMicroseconds: 0,
				width: 16,
				height: 16,
				sources: [{ mediaId: "media-cleanup" }],
			},
		},
	} as MessageEvent);

	const renderResponse = responses
		.slice(renderResponsesBeforeReopen)
		.at(-1) as {
		ok: boolean;
		error?: unknown;
	};
	expect(renderResponse.ok).toBe(false);
});

test("warmUp rejects unknown media and forwards registered media to the worker cache", async () => {
	const responses: unknown[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	createHeadlessWorkerHandler(scope, createInMemoryEngine());
	await scope.onmessage?.({
		data: { id: 1, method: "openSession", payload: { document } },
	} as MessageEvent);
	await Promise.resolve();
	const openSessionResponse = responses.at(-1);
	const sessionId =
		openSessionResponse &&
		typeof openSessionResponse === "object" &&
		"value" in openSessionResponse &&
		openSessionResponse.value &&
		typeof openSessionResponse.value === "object" &&
		"sessionId" in openSessionResponse.value
			? String(openSessionResponse.value.sessionId)
			: "";
	expect(sessionId).not.toBe("");

	// Unknown mediaId: the warmUp case must fail loudly so the main thread
	// can fall back to lazy init instead of assuming a warmed pipeline.
	await scope.onmessage?.({
		data: {
			id: 2,
			method: "warmUp",
			payload: { sessionId, mediaId: "media-unknown", time: 0 },
		},
	} as MessageEvent);
	const warmUpUnknown = responses.at(-1);
	expect(
		warmUpUnknown &&
			typeof warmUpUnknown === "object" &&
			"ok" in warmUpUnknown &&
			warmUpUnknown.ok === false,
	).toBe(true);
	// Registered-but-unreadable media (native-path in a web build):
	// videoCache.warmUp resolves false (ensurePipeline logs and swallows init
	// failures), surfaced through the worker response so the main thread's
	// prewarm guard can retry instead of assuming success.
	await scope.onmessage?.({
		data: {
			id: 3,
			method: "openMedia",
			payload: {
				sessionId,
				source: {
					mediaId: "media-warm",
					kind: "native-path",
					locator: "does-not-exist.mp4",
					telemetry: { name: "warm.mp4" },
				},
			},
		},
	} as MessageEvent);
	await scope.onmessage?.({
		data: {
			id: 4,
			method: "warmUp",
			payload: { sessionId, mediaId: "media-warm", time: 0 },
		},
	} as MessageEvent);
	const warmUnreadable = responses.at(-1);
	expect(
		warmUnreadable &&
			typeof warmUnreadable === "object" &&
			"ok" in warmUnreadable &&
			"value" in warmUnreadable &&
			warmUnreadable.ok === true &&
			warmUnreadable.value === false,
	).toBe(true);
});

test("worker runtime FPS updates the main-thread status samplers", async () => {
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string }) {
			if (message.method === "listCapabilities") {
				queueMicrotask(() =>
					onmessage?.({
						data: { kind: "response", id: message.id, ok: true, value: [] },
					} as MessageEvent),
				);
			}
		},
	} as unknown as Worker;

	await createWorkerHeadlessEngine(worker);
	worker.onmessage?.({
		data: { kind: "runtime-fps", metric: "decoder", fps: 29.7 },
	} as MessageEvent);
	worker.onmessage?.({
		data: { kind: "runtime-fps", metric: "composition", fps: 30.1 },
	} as MessageEvent);

	expect(decodingSampler.getFps()).toBe(29.7);
	expect(compositionSampler.getFps()).toBe(30.1);
});

test("worker panorama telemetry reaches the main-thread diagnostics store", async () => {
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string }) {
			if (message.method === "listCapabilities") {
				queueMicrotask(() =>
					onmessage?.({
						data: { kind: "response", id: message.id, ok: true, value: [] },
					} as MessageEvent),
				);
			}
		},
	} as unknown as Worker;
	const telemetry = {
		providerId: "org.example.panorama-provider",
		channel: "temporal-ema",
		instanceKey: "scene:clip",
		surfaceId: "preview",
		frameIndex: 42,
		ptsUs: 1_400_000,
		values: { mode: "nn-features", seamAlpha: 0.05 },
	} as const;

	await createWorkerHeadlessEngine(worker);
	worker.onmessage?.({
		data: { kind: "panorama-runtime-telemetry", telemetry },
	} as MessageEvent);

	expect(getPanoramaRuntimeTelemetrySnapshot()).toEqual([telemetry]);
});

test.each([
	"worker bootstrap failed",
	"WASM compositor trapped during renderFrame: GPU allocation panic",
	"Uncaught CompositorRuntimeError: WASM compositor trapped during renderFrame: GPU allocation panic",
])("worker startup error %s rejects the handshake and retires trapped runtimes", async (reason) => {
	let terminations = 0;
	const worker = {
		onmessage: null as Worker["onmessage"],
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		terminate() {
			terminations++;
		},
		postMessage() {
			queueMicrotask(() =>
				worker.onerror?.({
					error: new Error(reason),
					message: reason,
				} as ErrorEvent),
			);
		},
	} as unknown as Worker;

	await expect(createWorkerHeadlessEngine(worker)).rejects.toThrow(reason);
	expect(terminations).toBe(1);
});

test("worker bootstrap protocol errors reject and terminate the failed handshake worker", async () => {
	let terminations = 0;
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		terminate() {
			terminations++;
		},
		postMessage(message: { id: number }) {
			queueMicrotask(() =>
				onmessage?.({
					data: {
						kind: "response",
						id: message.id,
						ok: false,
						error: "headless worker bootstrap failed: WASM init",
					},
				} as MessageEvent),
			);
		},
	} as unknown as Worker;
	await expect(createWorkerHeadlessEngine(worker)).rejects.toThrow(
		"headless worker bootstrap failed: WASM init",
	);
	expect(terminations).toBe(1);
});

test.each([
	"error",
	"messageerror",
] as const)("a late thumbnail after Worker %s is closed by the receiver", async (event) => {
	let requestId = 0;
	const worker = {
		terminate() {},
		onmessage: null as Worker["onmessage"],
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage({ id, method }: { id: number; method: string }) {
			if (method === "thumbnailNext") {
				requestId = id;
				return;
			}
			queueMicrotask(() =>
				send(
					id,
					method === "listCapabilities"
						? []
						: {
								sessionId: "thumbnail-test",
								state: "ready",
								projectId: "worker",
								revision: { counter: 0, hash: "0".repeat(64) },
								providers: {},
							},
				),
			);
		},
	} as unknown as Worker;
	function send(id: number, value: unknown, thumbnailFrame?: true) {
		worker.onmessage?.({
			data: { kind: "response", id, ok: true, value, thumbnailFrame },
		} as MessageEvent);
	}
	const engine = await createWorkerHeadlessEngine(worker);
	const session = await engine.openSession({ document });
	if (!isWorkerSurfaceSession(session))
		throw new Error("Expected a Worker session");
	let closes = 0;
	const next = session.nextThumbnailStream("job");
	const bitmap = { close: () => closes++ };
	send(requestId, { type: "frame", frameIndex: 0, bitmap }, true);
	expect(await next).toMatchObject({ type: "frame", frameIndex: 0 });
	expect(closes).toBe(0);
	bitmap.close();

	const late = session.nextThumbnailStream("job");
	if (event === "error")
		worker.onerror?.({ message: "Worker stopped" } as ErrorEvent);
	else worker.onmessageerror?.(new MessageEvent("messageerror"));
	await expect(late).rejects.toThrow();
	const lateBitmap = { close: () => closes++ };
	send(requestId, { type: "frame", frameIndex: 1, bitmap: lateBitmap }, true);
	expect(closes).toBe(2);
});

test("failed session opens preserve structured errors without terminating the Worker", async () => {
	let terminations = 0;
	let opens = 0;
	const worker = {
		onmessage: null as Worker["onmessage"],
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		terminate() {
			terminations++;
		},
		postMessage(message: { id: number; method: string }) {
			const failOpen = message.method === "openSession" && ++opens === 1;
			queueMicrotask(() =>
				worker.onmessage?.({
					data: {
						kind: "response",
						id: message.id,
						ok: !failOpen,
						value:
							message.method === "listCapabilities"
								? []
								: {
										sessionId: "corrected-session",
										state: "ready",
										projectId: "worker",
										revision: document.revision,
										providers: {},
									},
						error: failOpen
							? {
									code: "provider-unavailable",
									message: "provider missing",
								}
							: undefined,
					},
				} as MessageEvent),
			);
		},
	} as unknown as Worker;
	const engine = await createWorkerHeadlessEngine(worker);
	await expect(engine.openSession({ document })).rejects.toMatchObject({
		code: "provider-unavailable",
		message: "provider missing",
	});
	expect(terminations).toBe(0);
	expect((await engine.openSession({ document })).describe()).toMatchObject({
		sessionId: "corrected-session",
	});
	expect(terminations).toBe(0);
});

test("worker relay errors retain native codes and diagnostics", async () => {
	let terminations = 0;
	const error = {
		code: "provider-unavailable",
		message: "native provider missing",
		detail: { providerId: "org.example.codec" },
	};
	const worker = {
		onmessage: null as Worker["onmessage"],
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number }) {
			queueMicrotask(() =>
				worker.onmessage?.({
					data: { kind: "response", id: message.id, ok: false, error },
				} as MessageEvent),
			);
		},
	} as unknown as Worker;
	worker.terminate = () => {
		terminations++;
	};
	await expect(createWorkerHeadlessEngine(worker)).rejects.toEqual(error);
	expect(terminations).toBe(1);
});

test("worker sends new thumbnail work after the queued detach and replacement attach", async () => {
	const posted: Array<{ id: number; method: string; payload?: unknown }> = [];
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const dispatchToClient = (data: unknown) => {
		const handler = worker.onmessage;
		if (handler) handler.call(worker, { data } as MessageEvent);
	};
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string; payload?: unknown }) {
			posted.push(message);
			const dispatch = dispatchToClient;
			if (message.method === "listCapabilities") {
				queueMicrotask(() =>
					dispatch({ kind: "response", id: message.id, ok: true, value: [] }),
				);
			}
			if (message.method === "openSession") {
				queueMicrotask(() =>
					dispatch({
						kind: "response",
						id: message.id,
						ok: true,
						value: {
							sessionId: "session",
							state: "ready",
							projectId: "worker",
							revision: { counter: 0, hash: "0".repeat(64) },
							providers: {},
						},
					}),
				);
			}
		},
	} as unknown as Worker;
	const engine = await createWorkerHeadlessEngine(worker);
	const session = (await engine.openSession({
		document,
	})) as WorkerSurfaceSession;
	const detach = session.detachSurface("preview");
	const attach = session.attachOffscreenSurface(
		{
			surfaceId: "preview",
			kind: "offscreen-canvas",
			width: 16,
			height: 16,
			version: 1,
		},
		{} as OffscreenCanvas,
	);
	const thumbnail = session.startThumbnailStream({
		asset: {
			id: "imported",
			name: "imported.mp4",
			type: "video",
			size: 0,
			lastModified: 1,
			source: { kind: "file", file: new File([], "imported.mp4") },
		},
		targetFrameCount: 1,
		frameHeight: 96,
	});

	await Promise.resolve();
	expect(posted.map((entry) => entry.method)).toEqual([
		"listCapabilities",
		"openSession",
		"detachSurface",
	]);
	const detachRequest = posted.at(-1);
	expect(detachRequest).toBeDefined();
	if (detachRequest) {
		dispatchToClient({
			kind: "response",
			id: detachRequest.id,
			ok: true,
		});
	}
	await detach;
	await Promise.resolve();
	expect(posted.at(-1)?.method).toBe("attachSurface");
	const attachRequest = posted.at(-1);
	expect(attachRequest).toBeDefined();
	if (attachRequest) {
		dispatchToClient({
			kind: "response",
			id: attachRequest.id,
			ok: true,
		});
	}
	await attach;
	await Promise.resolve();
	const thumbnailRequest = posted.at(-1);
	if (thumbnailRequest?.method !== "thumbnailStart")
		throw new Error("The queued thumbnail did not start after the attach");
	dispatchToClient({
		kind: "response",
		id: thumbnailRequest.id,
		ok: true,
		value: "thumbnail-job",
	});
	expect(await thumbnail).toBe("thumbnail-job");
});

test("native-texture capability reaches the JSON surface attach path", async () => {
	const posted: Array<{
		message: { id: number; method: string; payload?: unknown };
		transfer?: Transferable[];
	}> = [];
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const dispatchToClient = (data: unknown) => {
		const handler = worker.onmessage;
		if (handler) handler.call(worker, { data } as MessageEvent);
	};
	const capabilities = [
		{
			capability: "host.render.native-surface/v1",
			providers: ["org.rimecut.native-windows"],
		},
	];
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(
			message: { id: number; method: string; payload?: unknown },
			transfer?: Transferable[],
		) {
			posted.push({ message, transfer });
			const value =
				message.method === "listCapabilities"
					? capabilities
					: message.method === "openSession"
						? {
								sessionId: "session",
								state: "ready",
								projectId: "worker",
								revision: { counter: 0, hash: "0".repeat(64) },
								providers: {},
							}
						: undefined;
			queueMicrotask(() =>
				dispatchToClient({
					kind: "response",
					id: message.id,
					ok: true,
					value,
				}),
			);
		},
	} as unknown as Worker;
	const engine = await createWorkerHeadlessEngine(worker);
	const session = (await engine.openSession({
		document,
	})) as WorkerSurfaceSession;
	const surface = {
		surfaceId: "preview",
		kind: "native-texture" as const,
		width: 16,
		height: 16,
		version: 1,
	};

	expect(isWorkerTrackingSession(session)).toBe(true);
	expect(isWorkerSurfaceSession(session)).toBe(false);
	await session.attachSurface(surface);

	const attach = posted.find(
		({ message }) => message.method === "attachSurface",
	);
	expect(attach?.message.payload).toEqual({ sessionId: "session", surface });
	expect(attach?.transfer).toEqual([]);
});

test("worker session rejects operations after dispose", async () => {
	const posted: Array<{ id: number; method: string }> = [];
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string }) {
			posted.push(message);
			if (message.method === "listCapabilities")
				queueMicrotask(() =>
					onmessage?.({
						data: { kind: "response", id: message.id, ok: true, value: [] },
					} as MessageEvent),
				);
			if (message.method === "openSession")
				queueMicrotask(() =>
					onmessage?.({
						data: {
							kind: "response",
							id: message.id,
							ok: true,
							value: {
								...document.revision,
								sessionId: "session",
								state: "ready",
								projectId: document.projectId,
								providers: {},
							},
						},
					} as MessageEvent),
				);
			if (message.method === "dispose")
				queueMicrotask(() =>
					onmessage?.({
						data: { kind: "response", id: message.id, ok: true },
					} as MessageEvent),
				);
		},
	} as unknown as Worker;
	const engine = await createWorkerHeadlessEngine(worker);
	const session = (await engine.openSession({
		document,
	})) as WorkerSurfaceSession;
	await session.dispose();
	expect(() => session.releaseFrame("frame")).toThrow("session-disposed");
	expect(() =>
		session.selectProvider({
			capability: "runtime.media.codec/v1",
			selection: { providerId: "provider", capabilityVersion: "v1" },
		}),
	).toThrow("session-disposed");
	expect(() => session.subscribe(() => undefined)).toThrow("session-disposed");
	expect(posted.map(({ method }) => method)).toEqual([
		"listCapabilities",
		"openSession",
		"dispose",
	]);
});

test("worker session mirrors live provider identities after a provider selection", async () => {
	const capability = "compute.tracking.track/v1";
	const providerId = "org.rimecut.tracking-yolov8n";
	const liveProviders = {
		[capability]: { providerId, capabilityVersion: "v1" },
	};
	const posted: Array<{ method: string; payload?: unknown }> = [];
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const descriptor = (
		providers: Readonly<
			Record<string, { providerId: string; capabilityVersion: string }>
		>,
		counter: number,
	) => ({
		sessionId: "session",
		state: "ready",
		projectId: document.projectId,
		revision: { counter, hash: "0".repeat(64) },
		providers,
	});
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string; payload?: unknown }) {
			posted.push(message);
			const dispatch = (value: unknown) =>
				onmessage?.({
					data: { kind: "response", id: message.id, ok: true, value },
				} as MessageEvent);
			if (message.method === "listCapabilities") {
				queueMicrotask(() => dispatch([]));
			}
			if (message.method === "openSession") {
				queueMicrotask(() => dispatch(descriptor({}, 0)));
			}
			if (message.method === "selectProvider") {
				queueMicrotask(() =>
					dispatch({
						status: "applied",
						commandId: "select-1",
						nextRevision: { counter: 1, hash: "1".repeat(64) },
						patch: { ops: [] },
						document: { ...document, providers: liveProviders },
					}),
				);
			}
			if (message.method === "describe") {
				queueMicrotask(() => dispatch(descriptor(liveProviders, 1)));
			}
		},
	} as unknown as Worker;
	const engine = await createWorkerHeadlessEngine(worker);
	const session = await engine.openSession({ document });
	expect(session.describe().providers).toEqual({});

	const result = await session.selectProvider({
		capability,
		selection: { providerId, capabilityVersion: "v1" },
	});

	expect(result.status).toBe("applied");
	// The host mirror reports the live lease identity refreshed from the
	// worker, never the authored document projection of the command result.
	expect(session.describe().providers).toEqual(liveProviders);
	expect(posted.map(({ method }) => method)).toEqual([
		"listCapabilities",
		"openSession",
		"selectProvider",
		"describe",
	]);
});

test("worker session dispatches panorama pose broadcasts to subscribers", async () => {
	const posted: Array<{ id: number; method: string }> = [];
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string }) {
			posted.push(message);
			const dispatch = (data: unknown) => onmessage?.({ data } as MessageEvent);
			if (message.method === "listCapabilities") {
				queueMicrotask(() =>
					dispatch({ kind: "response", id: message.id, ok: true, value: [] }),
				);
			}
			if (message.method === "openSession") {
				queueMicrotask(() =>
					dispatch({
						kind: "response",
						id: message.id,
						ok: true,
						value: {
							sessionId: "session",
							state: "ready",
							projectId: document.projectId,
							revision: { counter: 0, hash: "0".repeat(64) },
							providers: {},
						},
					}),
				);
			}
		},
	} as unknown as Worker;
	const engine = await createWorkerHeadlessEngine(worker);
	const session = (await engine.openSession({
		document,
	})) as WorkerSurfaceSession;

	const received: unknown[] = [];
	const subscription = session.subscribePanoramaPose((update) => {
		received.push(update);
	});

	worker.onmessage?.({
		data: {
			kind: "panorama-pose",
			sessionId: "session",
			frame: 7,
			pose: {
				packedCalibration: [1, 0, 0, 0, 1, 0, 0, 0, 1],
				stabilizationQuaternion: [0.9, 0.1, -0.2, 0.3],
			},
		},
	} as MessageEvent);
	worker.onmessage?.({
		data: {
			kind: "panorama-pose",
			sessionId: "other-session",
			frame: 8,
			pose: null,
		},
	} as MessageEvent);

	expect(received).toEqual([
		{
			frame: 7,
			pose: {
				packedCalibration: [1, 0, 0, 0, 1, 0, 0, 0, 1],
				stabilizationQuaternion: [0.9, 0.1, -0.2, 0.3],
			},
		},
	]);
	subscription.unsubscribe();
	worker.onmessage?.({
		data: {
			kind: "panorama-pose",
			sessionId: "session",
			frame: 9,
			pose: null,
		},
	} as MessageEvent);
	expect(received).toHaveLength(1);
});

test("worker session dispatches panorama sphere frame broadcasts and closes unconsumed bitmaps", async () => {
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string }) {
			const dispatch = (data: unknown) => onmessage?.({ data } as MessageEvent);
			if (message.method === "listCapabilities") {
				queueMicrotask(() =>
					dispatch({ kind: "response", id: message.id, ok: true, value: [] }),
				);
			}
			if (message.method === "openSession") {
				queueMicrotask(() =>
					dispatch({
						kind: "response",
						id: message.id,
						ok: true,
						value: {
							sessionId: "session",
							state: "ready",
							projectId: document.projectId,
							revision: { counter: 0, hash: "0".repeat(64) },
							providers: {},
						},
					}),
				);
			}
			if (message.method === "dispose") {
				queueMicrotask(() =>
					dispatch({ kind: "response", id: message.id, ok: true }),
				);
			}
		},
	} as unknown as Worker;
	const engine = await createWorkerHeadlessEngine(worker);
	const session = (await engine.openSession({
		document,
	})) as WorkerSurfaceSession;

	const sphereRequest = {
		trackId: "main",
		elementId: "clip-1",
		mediaId: "media-1",
		namespace: "sphere-inspector:1:",
		width: 192,
		height: 192,
	};
	let unconsumedClosed = false;
	const unconsumedBitmap: ImageBitmap = {
		width: 192,
		height: 192,
		close() {
			unconsumedClosed = true;
		},
	};
	worker.onmessage?.({
		data: {
			kind: "panorama-sphere-frame",
			sessionId: "session",
			surfaceId: "preview",
			request: sphereRequest,
			result: { bitmap: unconsumedBitmap, fov: 100 },
		},
	} as MessageEvent);
	expect(unconsumedClosed).toBe(true);

	let deliveredClosed = false;
	const deliveredBitmap: ImageBitmap = {
		width: 192,
		height: 192,
		close() {
			deliveredClosed = true;
		},
	};
	const received: unknown[] = [];
	if (!session.subscribePanoramaSphereFrames) {
		throw new Error("Expected subscribePanoramaSphereFrames on WorkerSession");
	}
	const subscription = session.subscribePanoramaSphereFrames((frame) => {
		received.push(frame);
	});
	worker.onmessage?.({
		data: {
			kind: "panorama-sphere-frame",
			sessionId: "session",
			surfaceId: "preview",
			request: sphereRequest,
			result: { bitmap: deliveredBitmap, fov: 100 },
		},
	} as MessageEvent);
	expect(deliveredClosed).toBe(false);
	expect(received).toEqual([
		{
			surfaceId: "preview",
			request: sphereRequest,
			result: { bitmap: deliveredBitmap, fov: 100 },
		},
	]);

	subscription.unsubscribe();
	let postUnsubscribeClosed = false;
	const postUnsubscribeBitmap: ImageBitmap = {
		width: 192,
		height: 192,
		close() {
			postUnsubscribeClosed = true;
		},
	};
	worker.onmessage?.({
		data: {
			kind: "panorama-sphere-frame",
			sessionId: "session",
			surfaceId: "preview",
			request: sphereRequest,
			result: { bitmap: postUnsubscribeBitmap, fov: 100 },
		},
	} as MessageEvent);
	expect(postUnsubscribeClosed).toBe(true);
	await session.dispose();
});

test("native-texture worker sessions support tracking without offscreen preview", () => {
	const nativeSession = {
		surfaceKind: "native-texture",
		attachOffscreenSurface() {},
		configureTracking() {},
		disposeTracking() {},
		subscribeTrackingUpdates() {},
		subscribePanoramaPose() {},
	} as unknown as WorkerSurfaceSession;

	expect(isWorkerTrackingSession(nativeSession)).toBe(true);
	expect(isWorkerSurfaceSession(nativeSession)).toBe(false);
});
test("worker render applies preview element patches when re-evaluating the frame", async () => {
	const originalCanvas = Reflect.get(globalThis, "OffscreenCanvas");
	class MeasurementCanvas {
		getContext() {
			return {
				save() {},
				restore() {},
				measureText(content: string) {
					return {
						width: content.length * 10,
						actualBoundingBoxAscent: 8,
						actualBoundingBoxDescent: 2,
					};
				},
			};
		}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: MeasurementCanvas,
	});
	const responses: unknown[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message);
		},
	};
	const title = textElement({
		id: "txt",
		params: { content: "Committed", fontSize: 24 },
	});
	const scene = sceneWithTracks({
		overlayTracks: [textTrack({ elements: [title] })],
	});
	const previewDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				sceneId: scene.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: scene as unknown as Readonly<Record<string, unknown>>,
			},
		],
	};
	const session = {
		describe: () => ({
			sessionId: "session-preview-text",
			state: "ready",
			projectId: document.projectId,
			revision: document.revision,
			providers: {},
		}),
		subscribe: () => ({ unsubscribe: () => undefined }),
		snapshot: async () => previewDocument,
		render: async (payload: { renderPayload?: unknown }) => ({
			sessionId: "session-preview-text",
			surfaceId: "preview",
			revision: document.revision,
			frames: [],
			renderPayload: payload.renderPayload,
		}),
		openMedia: async () => ({ mediaId: "media" }),
		dispose: async () => undefined,
	} as never;
	const engine = {
		apiVersion: "0.4.0",
		listCapabilities: () => [],
		openSession: async () => session,
		listSessions: () => [],
	} as never;
	createHeadlessWorkerHandler(scope, engine);
	await scope.onmessage?.({
		data: {
			id: 1,
			method: "openSession",
			payload: { document: previewDocument },
		},
	} as MessageEvent);

	const renderWithPatches = async (
		previewElementPatches?: readonly {
			elementId: string;
			patch: Readonly<Record<string, unknown>>;
		}[],
	) => {
		await scope.onmessage?.({
			data: {
				id: 2,
				method: "render",
				payload: {
					sessionId: "session-preview-text",
					surfaceId: "preview",
					sceneId: scene.id,
					timeMicroseconds: 0,
					width: 192,
					height: 108,
					sources: [],
					...(previewElementPatches ? { previewElementPatches } : {}),
				},
			},
		} as MessageEvent);
		const response = responses.at(-1) as {
			ok: boolean;
			value?: {
				renderPayload?: {
					textures?: Array<{ kind?: string; content?: string }>;
				};
			};
			error?: unknown;
		};
		expect(response.ok, String(response.error)).toBe(true);
		const textRecipe = response.value?.renderPayload?.textures?.find(
			(texture) => texture.kind === "text",
		);
		return textRecipe?.content;
	};

	try {
		expect(await renderWithPatches()).toBe("Committed");
		expect(
			await renderWithPatches([
				{
					elementId: "txt",
					patch: { params: { content: "Draft" } },
				},
			]),
		).toBe("Draft");
		expect(await renderWithPatches()).toBe("Committed");
	} finally {
		if (originalCanvas !== undefined) {
			Object.defineProperty(globalThis, "OffscreenCanvas", {
				configurable: true,
				value: originalCanvas,
			});
		} else {
			Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		}
	}
});

test("cancels export while an earlier preview render is still pending", async () => {
	const preview = sceneWithTracks({ mainElements: [] });
	const seed: ProjectDocument = {
		...document,
		providers: {
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.web-codec",
				capabilityVersion: "v1",
			},
		},
		scenes: [
			{
				sceneId: preview.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: { ...preview },
			},
		],
	};
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const engine = createInMemoryEngine({
		exportJobFactory: createWorkerExportJob,
	});
	const open = engine.openSession.bind(engine);
	engine.openSession = async (options) => {
		const session = await open(options);
		const render = session.render.bind(session);
		session.render = async (request) => {
			entered.resolve();
			await release.promise;
			return render(request);
		};
		return session;
	};
	const responses: unknown[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage: (message) => responses.push(message),
	};
	const cleanup = createHeadlessWorkerHandler(scope, engine);
	const send = (id: number, method: string, payload: unknown) =>
		Promise.resolve(
			scope.onmessage?.({ data: { id, method, payload } } as MessageEvent),
		);
	await send(1, "openSession", { document: seed });
	const sessionId = (responses[0] as { value: { sessionId: string } }).value
		.sessionId;
	const rendering = send(2, "render", {
		sessionId,
		sceneId: preview.id,
		surfaceId: "preview",
		timeMicroseconds: 0,
		width: 16,
		height: 16,
		sources: [],
	});
	await entered.promise;
	const exporting = send(3, "exportResult", {
		sessionId,
		request: {
			sessionId,
			sceneId: preview.id,
			jobId: "cancel-before-render-drain",
			destination: {
				mediaId: "output",
				kind: "pool",
				locator: "worker/output.mp4",
			},
			startMicroseconds: 0,
			endMicroseconds: 1,
			encoderConfig: { includeAudio: false },
		},
	});
	const cancelling = send(4, "exportCancel", "cancel-before-render-drain");
	release.resolve();
	try {
		await Promise.all([rendering, exporting, cancelling]);
		const result = responses.find(
			(message) => (message as { id?: number }).id === 3,
		) as { ok: boolean; value: { status: string } };
		expect(result.ok).toBe(true);
		expect(result.value.status).toBe("cancelled");
	} finally {
		await send(5, "dispose", sessionId);
		await cleanup();
	}
});

test("a local AbortSignal cancels the real Worker job without crossing structured clone", async () => {
	let receive: Worker["onmessage"] = null;
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			queueMicrotask(() =>
				receive?.call(worker, { data: message } as MessageEvent),
			);
		},
	};
	const worker = {
		get onmessage() {
			return receive;
		},
		set onmessage(value: Worker["onmessage"]) {
			receive = value;
		},
		onerror: null,
		onmessageerror: null,
		postMessage(message: { payload?: { request?: { signal?: AbortSignal } } }) {
			// Browsers reject AbortSignal at this boundary. Bun's structured
			// clone is more permissive, so preserve the browser restriction.
			if (message.payload?.request?.signal)
				throw new DOMException(
					"AbortSignal object could not be cloned",
					"DataCloneError",
				);
			const data = structuredClone(message);
			queueMicrotask(() => {
				void scope.onmessage?.({ data } as MessageEvent);
			});
		},
	} as unknown as Worker;
	const backing = createInMemoryEngine({
		exportJobFactory: createWorkerExportJob,
	});
	const cleanup = createHeadlessWorkerHandler(scope, backing);
	const engine = await createWorkerHeadlessEngine(worker);
	const scene = sceneWithTracks({ mainElements: [] });
	const session = await engine.openSession({
		document: {
			...document,
			providers: {
				"runtime.media.codec/v1": {
					providerId: "org.rimecut.web-codec",
					capabilityVersion: "v1",
				},
			},
			scenes: [
				{
					sceneId: scene.id,
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: { ...scene },
				},
			],
		},
	});
	const abort = new AbortController();
	try {
		const job = session.export({
			sessionId: session.describe().sessionId,
			jobId: "signal-local",
			sceneId: scene.id,
			destination: {
				mediaId: "signal-output",
				kind: "pool",
				locator: "worker/signal.mp4",
			},
			startMicroseconds: 0,
			endMicroseconds: 1,
			encoderConfig: { includeAudio: false },
			signal: abort.signal,
		});
		abort.abort();
		expect(await job.result()).toMatchObject({
			jobId: "signal-local",
			status: "cancelled",
		});
		expect(job.status).toBe("cancelled");
	} finally {
		await session.dispose();
		await cleanup();
	}
});

test("worker queues new thumbnail work until an in-flight provider switch and descriptor refresh finish", async () => {
	const posted: Array<{ id: number; method: string; payload?: unknown }> = [];
	let onmessage: ((event: MessageEvent) => void) | null = null;
	const dispatchToClient = (data: unknown) => {
		const handler = worker.onmessage;
		if (handler) handler.call(worker, { data } as MessageEvent);
	};
	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: { id: number; method: string; payload?: unknown }) {
			posted.push(message);
			if (message.method === "listCapabilities") {
				queueMicrotask(() =>
					dispatchToClient({
						kind: "response",
						id: message.id,
						ok: true,
						value: [],
					}),
				);
			}
			if (message.method === "openSession") {
				queueMicrotask(() =>
					dispatchToClient({
						kind: "response",
						id: message.id,
						ok: true,
						value: {
							sessionId: "session",
							state: "ready",
							projectId: "worker",
							revision: { counter: 0, hash: "0".repeat(64) },
							providers: {
								"runtime.media.codec/v1": {
									providerId: "org.rimecut.native-windows",
									capabilityVersion: "v1",
								},
							},
						},
					}),
				);
			}
		},
	} as unknown as Worker;
	const engine = await createWorkerHeadlessEngine(worker);
	const session = (await engine.openSession({
		document,
	})) as WorkerSurfaceSession;

	const startedThumbnails: Array<Promise<string>> = [];
	const preserveFlags: boolean[] = [];
	const unsubscribe = session.subscribeThumbnailLifecycle((preserveAtlas) => {
		preserveFlags.push(preserveAtlas);
		if (startedThumbnails.length > 0) return;
		startedThumbnails.push(
			session.startThumbnailStream({
				asset: {
					id: "pano",
					name: "pano.rimv",
					type: "video",
					size: 0,
					lastModified: 1,
					source: { kind: "file", file: new File([], "pano.rimv") },
				},
				targetFrameCount: 4,
				frameHeight: 96,
			}),
		);
	});
	try {
		const switchPromise = session.apply({
			kind: "project.set-providers",
			commandId: "switch-to-web",
			expectedRevision: 0,
			payload: {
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
			},
		});

		await Promise.resolve();
		await Promise.resolve();
		expect(preserveFlags).toEqual([true]);
		expect(startedThumbnails).toHaveLength(1);
		expect(posted.map((entry) => entry.method)).toEqual([
			"listCapabilities",
			"openSession",
			"apply",
		]);

		const applyRequest = posted.at(-1);
		if (!applyRequest || applyRequest.method !== "apply")
			throw new Error("Expected apply request");
		dispatchToClient({
			kind: "response",
			id: applyRequest.id,
			ok: true,
			value: {
				status: "applied",
				commandId: "switch-to-web",
				nextRevision: { counter: 1, hash: "1".repeat(64) },
				patch: { ops: [] },
				document,
			},
		});

		await Promise.resolve();
		await Promise.resolve();
		// Still gated while refreshDescriptor ("describe") is in flight.
		expect(posted.map((entry) => entry.method)).toEqual([
			"listCapabilities",
			"openSession",
			"apply",
			"describe",
		]);

		const describeRequest = posted.at(-1);
		if (!describeRequest || describeRequest.method !== "describe")
			throw new Error("Expected describe request");
		dispatchToClient({
			kind: "response",
			id: describeRequest.id,
			ok: true,
			value: {
				sessionId: "session",
				state: "ready",
				projectId: "worker",
				revision: { counter: 1, hash: "1".repeat(64) },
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
			},
		});

		await switchPromise;
		await Promise.resolve();
		await Promise.resolve();
		const thumbnailRequest = posted.at(-1);
		if (thumbnailRequest?.method !== "thumbnailStart")
			throw new Error("Expected thumbnailStart after provider switch settled");
		dispatchToClient({
			kind: "response",
			id: thumbnailRequest.id,
			ok: true,
			value: "thumbnail-after-switch",
		});
		expect(await startedThumbnails[0]).toBe("thumbnail-after-switch");

		const gyroSwitch = session.selectProvider({
			capability: "compute.gyro.fusion/v1",
			selection: {
				providerId: "org.rimecut.gyro-default",
				capabilityVersion: "v1",
			},
		});
		const selectRequest = posted.at(-1);
		if (!selectRequest || selectRequest.method !== "selectProvider")
			throw new Error("Expected selectProvider request");
		dispatchToClient({
			kind: "response",
			id: selectRequest.id,
			ok: true,
			value: {
				status: "applied",
				commandId: "switch-gyro",
				nextRevision: { counter: 2, hash: "2".repeat(64) },
				patch: { ops: [] },
				document,
			},
		});
		await Promise.resolve();
		await Promise.resolve();
		const describeAfterGyro = posted.at(-1);
		if (!describeAfterGyro || describeAfterGyro.method !== "describe")
			throw new Error("Expected describe request after selectProvider");
		dispatchToClient({
			kind: "response",
			id: describeAfterGyro.id,
			ok: true,
			value: {
				sessionId: "session",
				state: "ready",
				projectId: "worker",
				revision: { counter: 2, hash: "2".repeat(64) },
				providers: {
					"runtime.media.codec/v1": {
						providerId: "org.rimecut.web-codec",
						capabilityVersion: "v1",
					},
					"runtime.gpu.device/v1": {
						providerId: "org.rimecut.web-gpu",
						capabilityVersion: "v1",
					},
					"compute.gyro.fusion/v1": {
						providerId: "org.rimecut.gyro-default",
						capabilityVersion: "v1",
					},
				},
			},
		});
		await gyroSwitch;
		expect(preserveFlags).toEqual([true, false]);
	} finally {
		unsubscribe();
	}
});

test("worker attachSurface drains an in-flight thumbnail stream before initializing the new compositor", async () => {
	const responses: Array<{ id?: number; ok?: boolean; value?: unknown }> = [];
	const events: string[] = [];
	const openStarted = Promise.withResolvers<number>();
	const releaseOpen = Promise.withResolvers<void>();
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			const record = message as {
				kind?: string;
				id?: number;
				command?: string;
				ok?: boolean;
				value?: unknown;
			};
			if (record.kind === "native-invoke-request" && record.id !== undefined) {
				const invokeId = record.id;
				events.push(`native:${record.command}`);
				if (record.command === "media_open") {
					openStarted.resolve(invokeId);
					void releaseOpen.promise.then(() => {
						scope.onmessage?.({
							data: {
								kind: "native-invoke-response",
								id: invokeId,
								ok: true,
								value: { durationSecs: 10, videoTrackCount: 1 },
							},
						} as MessageEvent);
					});
					return;
				}
				if (record.command === "media_close") {
					queueMicrotask(() => {
						scope.onmessage?.({
							data: {
								kind: "native-invoke-response",
								id: invokeId,
								ok: true,
								value: undefined,
							},
						} as MessageEvent);
					});
					return;
				}
			}
			responses.push(record);
		},
	};
	const nativeDocument = {
		...document,
		providers: {
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
		},
	};
	const engine = createInMemoryEngine();
	const nativeOpen = engine.openSession.bind(engine);
	const nativeSessionEngine: HeadlessEngine = {
		...engine,
		async openSession(options) {
			const session = await nativeOpen(options);
			const descriptor = session.describe();
			const patched = Object.create(
				Object.getPrototypeOf(session),
				Object.getOwnPropertyDescriptors(session),
			) as typeof session;
			patched.describe = () => ({
				...descriptor,
				providers: nativeDocument.providers,
			});
			return patched;
		},
	};
	const cleanup = createHeadlessWorkerHandler(scope, nativeSessionEngine, {
		enableNativeCodecBridge: true,
		createCompositor: async () => ({
			initialize: async () => {
				events.push("compositor:init");
			},
			provider: () => ({}) as never,
			dispose: async () => undefined,
			render: async () => true,
		}),
	});
	const send = (id: number, method: string, payload: unknown) =>
		scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
	try {
		await send(1, "openSession", { document });
		const sessionId = (responses[0]?.value as { sessionId: string }).sessionId;
		await send(2, "thumbnailStart", {
			sessionId,
			request: {
				asset: {
					id: "in-flight-pano",
					name: "pano.rimv",
					type: "video",
					size: 0,
					lastModified: 1,
					source: { kind: "native-path", path: "D:/media/pano.rimv" },
				},
				targetFrameCount: 4,
				frameHeight: 96,
			},
		});
		const jobId = responses.find((entry) => entry.id === 2)?.value as string;
		const nextPending = send(3, "thumbnailNext", { sessionId, jobId });
		await openStarted.promise;

		const attachPending = send(4, "attachSurface", {
			sessionId,
			surface: {
				surfaceId: "preview",
				kind: "offscreen-canvas",
				width: 16,
				height: 16,
				version: 1,
			},
			canvas: {} as OffscreenCanvas,
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(events).toEqual(["native:media_open"]);

		releaseOpen.resolve();
		await Promise.all([attachPending, nextPending]);
		expect(events).toEqual([
			"native:media_open",
			"native:media_close",
			"compositor:init",
		]);
		await send(5, "dispose", sessionId);
	} finally {
		await cleanup();
	}
});

test("stale offscreen preview render and warmUp after switching to native skip Worker decode while web detach preserves videoCache", async () => {
	const nativeCommands: string[] = [];
	const responses: Array<{ id?: number; ok?: boolean; value?: unknown }> = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			const record = message as {
				kind?: string;
				id?: number;
				command?: string;
				ok?: boolean;
				value?: unknown;
			};
			if (record.kind === "native-invoke-request" && record.id !== undefined) {
				nativeCommands.push(String(record.command));
				const invokeId = record.id;
				queueMicrotask(() => {
					scope.onmessage?.({
						data: {
							kind: "native-invoke-response",
							id: invokeId,
							ok: true,
							value:
								record.command === "media_open"
									? {
											width: 3840,
											height: 3840,
											durationSecs: 10,
											frameRate: 30,
											videoTrackCount: 2,
										}
									: undefined,
						},
					} as MessageEvent);
				});
				return;
			}
			responses.push(record);
		},
	};
	let activeProviderId = "org.rimecut.web-codec";
	const engine = createInMemoryEngine();
	const baseOpen = engine.openSession.bind(engine);
	const switchableEngine: HeadlessEngine = {
		...engine,
		async openSession(options) {
			const session = await baseOpen(options);
			return new Proxy(session, {
				get(target, prop) {
					if (prop === "describe") {
						return () => ({
							...target.describe(),
							providers: {
								"runtime.media.codec/v1": {
									providerId: activeProviderId,
									capabilityVersion: "v1",
								},
							},
						});
					}
					const value = Reflect.get(target, prop, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
	let compositorRenderCalls = 0;
	const clearAllSpy = spyOn(videoCache, "clearAll");
	const cleanup = createHeadlessWorkerHandler(scope, switchableEngine, {
		enableNativeCodecBridge: true,
		createCompositor: async () => ({
			initialize: async () => undefined,
			provider: () => ({}) as never,
			dispose: async () => undefined,
			render: async () => {
				compositorRenderCalls += 1;
				return true;
			},
		}),
	});
	const send = (id: number, method: string, payload: unknown) =>
		scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
	try {
		await send(1, "openSession", { document: cleanupDocument });
		const sessionId = (responses[0]?.value as { sessionId: string }).sessionId;
		await send(2, "openMedia", {
			sessionId,
			source: {
				mediaId: "media-cleanup",
				kind: "native-path",
				locator: "D:/media/8k30p.OSV",
				telemetry: {
					name: "8k30p.OSV",
					type: "video",
				},
			},
		});
		await send(3, "attachSurface", {
			sessionId,
			surface: {
				surfaceId: "preview",
				kind: "offscreen-canvas",
				width: 640,
				height: 360,
				version: 1,
			},
			canvas: {} as OffscreenCanvas,
		});

		// Detaching while still on web decode must NEVER clear WebCodecs pipelines.
		clearAllSpy.mockClear();
		await send(4, "detachSurface", { sessionId, surfaceId: "preview" });
		expect(clearAllSpy).toHaveBeenCalledTimes(0);

		// Re-attach web offscreen preview, then simulate Session switching its
		// active codec lease to native before the main thread detaches "preview".
		await send(5, "attachSurface", {
			sessionId,
			surface: {
				surfaceId: "preview",
				kind: "offscreen-canvas",
				width: 640,
				height: 360,
				version: 1,
			},
			canvas: {} as OffscreenCanvas,
		});
		expect(responses.find((entry) => entry.id === 5)?.ok).toBe(true);
		activeProviderId = "org.rimecut.native-windows";

		await send(6, "warmUp", {
			sessionId,
			mediaId: "media-cleanup",
			time: 0,
		});
		const warmUpResp = responses.find((entry) => entry.id === 6);
		expect(warmUpResp?.ok).toBe(true);
		expect(warmUpResp?.value).toBe(false);

		await send(7, "render", {
			sessionId,
			surfaceId: "preview",
			sceneId: cleanupScene.id,
			timeMicroseconds: 0,
			width: 640,
			height: 360,
			sources: [
				{
					mediaId: "media-cleanup",
					kind: "native-path",
					locator: "D:/media/8k30p.OSV",
				},
			],
		});
		const renderResp = responses.find((entry) => entry.id === 7);
		expect(renderResp?.ok).toBe(true);
		expect((renderResp?.value as { frames: unknown[] }).frames).toEqual([]);
		expect(compositorRenderCalls).toBe(0);
		expect(nativeCommands).toEqual([]);

		// Detaching "preview" after switching to native cleans up Worker decode caches.
		clearAllSpy.mockClear();
		await send(8, "detachSurface", { sessionId, surfaceId: "preview" });
		expect(clearAllSpy).toHaveBeenCalledTimes(1);

		await send(9, "dispose", sessionId);
	} finally {
		clearAllSpy.mockRestore();
		await cleanup();
	}
});

test("Worker preview render caches ProjectDocument per revision across steady-state frames, applied edits, and async project-patched echoes", async () => {
	const cachedScene = sceneWithTracks({});
	const cachedDocument: ProjectDocument = {
		...document,
		scenes: [
			{
				sceneId: cachedScene.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: JSON.parse(JSON.stringify(cachedScene)),
			},
		],
	};
	const responses: Array<{ id?: number; ok?: boolean; value?: unknown }> = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			responses.push(message as { id?: number; ok?: boolean; value?: unknown });
		},
	};
	let snapshotCalls = 0;
	const eventHolder: { listener: ((event: SessionEvent) => void) | null } = {
		listener: null,
	};
	let simulatedRevision = cachedDocument.revision;
	let simulatedDocument = cachedDocument;
	const baseEngine = createInMemoryEngine();
	const countingEngine: HeadlessEngine = {
		...baseEngine,
		async openSession(options) {
			const session = await baseEngine.openSession(options);
			simulatedRevision = session.describe().revision;
			simulatedDocument = await session.snapshot();
			return new Proxy(session, {
				get(target, prop) {
					if (prop === "describe") {
						return () => ({
							...target.describe(),
							revision: simulatedRevision,
						});
					}
					if (prop === "snapshot") {
						return async () => {
							snapshotCalls += 1;
							return simulatedDocument;
						};
					}
					if (prop === "subscribe") {
						return (listener: (event: SessionEvent) => void) => {
							eventHolder.listener = listener;
							return target.subscribe(listener);
						};
					}
					if (prop === "apply") {
						return async (command: ProjectCommand) => {
							const result = await target.apply(command);
							if (result.status === "applied") {
								simulatedRevision = result.nextRevision;
								simulatedDocument = result.document;
							}
							return result;
						};
					}
					const value = Reflect.get(target, prop, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};

	const cleanup = createHeadlessWorkerHandler(scope, countingEngine, {
		createCompositor: async () => ({
			initialize: async () => undefined,
			provider: () => ({}) as never,
			dispose: async () => undefined,
			render: async () => true,
		}),
	});
	const send = (id: number, method: string, payload: unknown) =>
		scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
	try {
		await send(1, "openSession", { document: cachedDocument });
		const sessionId = (responses[0]?.value as { sessionId: string }).sessionId;
		await send(2, "attachSurface", {
			sessionId,
			surface: {
				surfaceId: "preview",
				kind: "offscreen-canvas",
				width: 640,
				height: 360,
				version: 1,
			},
			canvas: {} as OffscreenCanvas,
		});
		expect(snapshotCalls).toBe(0);

		// First preview frame populates the snapshot cache; steady-state frames make 0 snapshot calls.
		for (let i = 0; i < 5; i += 1) {
			await send(10 + i, "render", {
				sessionId,
				surfaceId: "preview",
				sceneId: cachedScene.id,
				timeMicroseconds: i * 16_667,
				width: 640,
				height: 360,
				sources: [],
			});
			expect(responses.find((entry) => entry.id === 10 + i)?.ok).toBe(true);
		}
		expect(snapshotCalls).toBe(1);

		// Applying a command caches result.document directly (0 extra snapshot calls),
		// and a late Tauri async project-patched echo for the same revision does NOT evict it.
		await send(20, "apply", {
			sessionId,
			command: {
				kind: "project.update-metadata",
				commandId: "cmd-title",
				expectedRevision: simulatedRevision.counter,
				payload: { title: "Updated without snapshot roundtrip" },
			},
		});
		expect(responses.find((entry) => entry.id === 20)?.ok).toBe(true);
		eventHolder.listener?.({
			type: "project-patched",
			revision: simulatedRevision,
			patch: {
				ops: [
					{
						op: "replace",
						path: "/metadata/title",
						value: "Updated without snapshot roundtrip",
					},
				],
			},
		});
		await send(21, "render", {
			sessionId,
			surfaceId: "preview",
			sceneId: cachedScene.id,
			timeMicroseconds: 100_000,
			width: 640,
			height: 360,
			sources: [],
		});
		expect(responses.find((entry) => entry.id === 21)?.ok).toBe(true);
		expect(snapshotCalls).toBe(1);

		// Out-of-band external patch with a newer revision invalidates the cache and refreshes once.
		const externalRev = {
			counter: simulatedRevision.counter + 1,
			hash: "f".repeat(64),
		};
		simulatedRevision = externalRev;
		simulatedDocument = { ...simulatedDocument, revision: externalRev };
		eventHolder.listener?.({
			type: "project-patched",
			revision: externalRev,
			patch: { ops: [] },
		});
		await send(22, "render", {
			sessionId,
			surfaceId: "preview",
			sceneId: cachedScene.id,
			timeMicroseconds: 133_333,
			width: 640,
			height: 360,
			sources: [],
		});
		await send(23, "render", {
			sessionId,
			surfaceId: "preview",
			sceneId: cachedScene.id,
			timeMicroseconds: 166_667,
			width: 640,
			height: 360,
			sources: [],
		});
		expect(snapshotCalls).toBe(2);

		await send(24, "dispose", sessionId);
	} finally {
		await cleanup();
	}
});

test("native-invoke-response transfers ArrayBuffer and full-buffer typed array views zero-copy and mediaAssetToRenderSourceDescriptor omits telemetry", async () => {
	const posted: Array<{ message: unknown; transfer?: Transferable[] }> = [];
	const fakeWorker = {
		onmessage: null as ((event: MessageEvent) => void) | null,
		onerror: null as ((event: ErrorEvent) => void) | null,
		onmessageerror: null as ((event: MessageEvent) => void) | null,
		terminate() {},
		postMessage(message: unknown, transfer?: Transferable[]) {
			posted.push({ message, transfer });
			const req = message as { id?: number; method?: string };
			if (req.method === "listCapabilities" && req.id !== undefined) {
				queueMicrotask(() => {
					fakeWorker.onmessage?.({
						data: { kind: "response", id: req.id, ok: true, value: [] },
					} as MessageEvent);
				});
			}
		},
	} as unknown as Worker;

	const rangeBuffer = new Uint8Array([10, 20, 30, 40]).buffer;
	const rgbaPixels = new Uint8Array([255, 0, 128, 255]);
	const backingPool = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
	const slicedView = backingPool.subarray(2, 6);

	await createWorkerHeadlessEngine(fakeWorker, {
		nativeInvoke: async (_pluginId, command) => {
			if (command === "media_read_range") return rangeBuffer;
			if (command === "subarray_view") return slicedView;
			return { size: 4 };
		},
		nativeInvokeBinary: async () => rgbaPixels,
	});
	posted.length = 0;

	fakeWorker.onmessage?.({
		data: {
			kind: "native-invoke-request",
			id: 101,
			pluginId: "host-media-source",
			command: "media_read_range",
		},
	} as MessageEvent);
	fakeWorker.onmessage?.({
		data: {
			kind: "native-invoke-request",
			id: 102,
			pluginId: "host-preview",
			command: "read-texture-rgba",
			binary: true,
			payload: new Uint8Array([1]),
		},
	} as MessageEvent);
	fakeWorker.onmessage?.({
		data: {
			kind: "native-invoke-request",
			id: 103,
			pluginId: "host-media-source",
			command: "subarray_view",
		},
	} as MessageEvent);
	await new Promise((resolve) => setTimeout(resolve, 0));

	expect(posted).toHaveLength(3);
	const byId = new Map(
		posted.map((entry) => [(entry.message as { id: number }).id, entry]),
	);
	expect(byId.get(101)?.transfer).toEqual([rangeBuffer]);
	expect(byId.get(102)?.transfer).toEqual([rgbaPixels.buffer]);
	// Subarray views sharing a larger ArrayBuffer must NOT detach the shared backing buffer.
	expect(byId.get(103)?.transfer).toEqual([]);

	const renderDescriptor = mediaAssetToRenderSourceDescriptor("proj-1", {
		id: "asset-gyro",
		name: "clip.rimv",
		type: "video",
		size: 1024,
		lastModified: 1,
		source: { kind: "native-path", path: "D:/clips/clip.rimv" },
		gyro: { hasImu: true } as never,
		panoramic: { projection: "fisheye" } as never,
	});
	expect(renderDescriptor).toEqual({
		mediaId: "asset-gyro",
		kind: "native-path",
		locator: "D:/clips/clip.rimv",
	});
	expect("telemetry" in renderDescriptor).toBe(false);
});

test("WorkerSurfaceSession.setPlaybackState ignores transitions after dispose without emitting transport errors", async () => {
	const posted: unknown[] = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage(message) {
			posted.push(message);
		},
	};
	createHeadlessWorkerHandler(scope, createInMemoryEngine());
	const fakeWorker = {
		onmessage: null as ((event: MessageEvent) => void) | null,
		onerror: null,
		postMessage(message: unknown) {
			posted.push(message);
			void scope.onmessage?.({ data: message } as MessageEvent);
		},
		terminate() {},
	};
	const originalPost = scope.postMessage.bind(scope);
	scope.postMessage = (message) => {
		originalPost(message);
		fakeWorker.onmessage?.({ data: message } as MessageEvent);
	};

	const engine = await createWorkerHeadlessEngine(
		fakeWorker as unknown as Worker,
	);
	const session = (await engine.openSession({
		document,
	})) as unknown as WorkerSurfaceSession;
	const errors: string[] = [];
	session.subscribe((event) => {
		if (event.type === "error") errors.push(event.error.message);
	});
	await session.dispose();
	posted.length = 0;

	expect(() =>
		session.setPlaybackState({ active: true, scrubbing: false }),
	).not.toThrow();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(posted).toEqual([]);
	expect(errors).toEqual([]);
});
