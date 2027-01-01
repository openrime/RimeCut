import { afterEach, describe, expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { WorkerSurfaceSession } from "@/lib/headless/worker-adapter";
import type { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import type { Canvas2dPreviewCompositor } from "@/services/renderer/canvas2d-preview-compositor";
import type { PanoramaSphereCapture } from "@/services/renderer/panorama-sphere-preview";
import { PreviewRenderGate } from "@/services/renderer/preview-render-gate";
import { WorkerPreviewSurfaceController } from "@/services/renderer/preview-surface-lifecycle";
import { createPromiseResolvers } from "@/utils/promise";
import {
	createPreviewSurfaceDriver,
	MainThreadPreviewDriver,
	type PreviewDriverHost,
	WorkerPreviewDriver,
} from "./preview-drivers";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function createMockCanvas() {
	let removed = false;
	const offscreen = { kind: "offscreen" } as unknown as OffscreenCanvas;
	const canvas = {
		width: 0,
		height: 0,
		style: { width: "", height: "", display: "", opacity: "" },
		removed: () => removed,
		transferControlToOffscreen: () => offscreen,
		getContext: () => ({ fillRect: () => {} }),
		remove: () => {
			removed = true;
		},
	};
	return {
		canvas: canvas as unknown as HTMLCanvasElement,
		offscreen,
		isRemoved: () => removed,
	};
}

function createMockWrapper() {
	const children: unknown[] = [];
	return {
		wrapper: {
			appendChild: (node: unknown) => {
				children.push(node);
				return node;
			},
		} as unknown as HTMLElement,
		children,
	};
}

function installMockDocument(factory: () => HTMLCanvasElement) {
	const original = Object.getOwnPropertyDescriptor(globalThis, "document");
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => factory() },
	});
	cleanups.push(() => {
		if (original) Object.defineProperty(globalThis, "document", original);
		else Reflect.deleteProperty(globalThis, "document");
	});
}

describe("preview surface drivers", () => {
	test("factory selects WorkerPreviewDriver only for worker mode with an offscreen WorkerSurfaceSession", () => {
		const workerSession = {
			surfaceKind: "offscreen-canvas",
			attachOffscreenSurface: async () => {},
			detachSurface: async () => {},
		} as unknown as WorkerSurfaceSession;
		const renderer = {} as CanvasRenderer;
		const host = {} as PreviewDriverHost;

		expect(
			createPreviewSurfaceDriver({
				mode: "worker",
				session: workerSession,
				renderer,
				host,
			}),
		).toBeInstanceOf(WorkerPreviewDriver);
		expect(
			createPreviewSurfaceDriver({
				mode: "main-gpu",
				session: workerSession,
				renderer,
				host,
			}),
		).toBeInstanceOf(MainThreadPreviewDriver);
		expect(
			createPreviewSurfaceDriver({
				mode: "degraded",
				session: null,
				renderer,
				host,
			}),
		).toBeInstanceOf(MainThreadPreviewDriver);
	});

	test("WorkerPreviewDriver mounts OffscreenCanvas, presents frame, continues playback, and cleans up on dispose", async () => {
		const mockCanvas = createMockCanvas();
		installMockDocument(() => mockCanvas.canvas);
		const { wrapper, children } = createMockWrapper();

		const previewSurface = new WorkerPreviewSurfaceController();
		const renderDone = createPromiseResolvers<{
			frames: Array<{ handle: { frameId: string } }>;
			sourceFrames: Array<{
				elementId: string;
				sourcePtsUs: number;
				elementLocalTime: number;
			}>;
		}>();
		let currentTime = 4_000;
		let isPlaying = true;
		let renderCalls = 0;
		let detachCalls = 0;
		let syncOriginCalls = 0;
		let continuationCalls = 0;
		let activeSessionId: string | undefined;
		const scopeSources: unknown[] = [];

		const session = {
			surfaceKind: "offscreen-canvas",
			describe: () => ({ sessionId: "session-1" }),
			attachOffscreenSurface: async () => {},
			detachSurface: async () => {
				detachCalls++;
			},
			setPlaybackState: () => {},
			setPanoramaPreviewOverrides: () => {},
			render: async () => {
				renderCalls++;
				return renderDone.promise;
			},
			releaseFrame: async () => {},
		} as unknown as WorkerSurfaceSession;

		const renderer = {
			setPreviewSessionId: () => {},
		} as unknown as CanvasRenderer;

		const editor = {
			getHeadlessSession: () => session,
			renderer: {
				isDegraded: false,
				contentRevision: "rev-1",
				previewSurface,
				panoramaSphere: {
					takeRequest: () => null,
					bindOwner: () => {},
					present: () => {},
				},
				invalidate: () => {},
				recordPresentedSourceFrames: () => {},
			},
			playback: {
				getIsPlaying: () => isPlaying,
				getIsScrubbing: () => false,
				getCurrentTime: () => currentTime,
				syncPlaybackOrigin: () => {
					syncOriginCalls++;
				},
			},
			timeline: {
				getVersion: () => 1,
				getWorkerPanoramaPreviewOverrides: () => new Map(),
				getPreviewElementPatches: () => [],
			},
			scenes: {
				getVersion: () => 1,
				getActiveScene: () => ({ id: "scene-main" }),
			},
			project: {
				getActive: () => ({
					metadata: { id: "proj-1" },
					settings: {
						fps: { numerator: 30, denominator: 1 },
						canvasSize: { width: 1920, height: 1080 },
					},
				}),
				getActiveOrNull: () => ({ metadata: { id: "proj-1" } }),
			},
			media: {
				getAssets: () => [],
			},
		} as unknown as EditorCore;

		const host: PreviewDriverHost = {
			editor,
			width: 1920,
			height: 1080,
			renderGate: new PreviewRenderGate(),
			sphereCapture: {} as PanoramaSphereCapture,
			getActiveRenderer: () => renderer,
			getOrCreateDegradedCanvas: () => mockCanvas.canvas,
			getDegradedCanvas: () => mockCanvas.canvas,
			getDegradedCompositor: () => ({}) as Canvas2dPreviewCompositor,
			getSeekRevision: () => 0,
			isCurrentPreviewSession: (id) => activeSessionId === id,
			onPreviewSessionAttach: (id) => {
				activeSessionId = id;
			},
			onPreviewSessionRelease: (id) => {
				if (activeSessionId === id) activeSessionId = undefined;
			},
			recordPresentedFrames: () => {},
			onWorkerFallback: () => {},
			reportFallbackPresented: () => {},
			reportPreviewFailure: () => {},
			reportDeduplicatedError: () => {},
			scheduleContinuation: () => {
				continuationCalls++;
			},
		};

		const driver = new WorkerPreviewDriver(session, renderer, host, {
			scopes: {
				setWorkerSource: (source) => {
					scopeSources.push(source);
				},
				sourceRevision: () => 1,
			},
			sampler: { tick: () => {} },
			createPreviewSessionId: () => "preview-worker-1",
		});

		expect(driver.mount(wrapper)).toBe(true);
		expect(children).toEqual([mockCanvas.canvas]);
		expect(mockCanvas.canvas.style.opacity).toBe("0");
		expect(scopeSources).toEqual([session]);

		// Wait for async attach microtask to mark the worker surface ready.
		await Promise.resolve();
		await Promise.resolve();
		expect(previewSurface.isReady(session)).toBe(true);

		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "web",
		});
		expect(renderCalls).toBe(1);

		// Advance playback time while Worker render is in flight so continuation triggers.
		currentTime = 8_000;
		renderDone.resolve({
			frames: [],
			sourceFrames: [
				{ elementId: "clip-1", sourcePtsUs: 0, elementLocalTime: 0 },
			],
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockCanvas.canvas.style.opacity).toBe("1");
		expect(syncOriginCalls).toBe(1);
		expect(continuationCalls).toBe(1);

		isPlaying = false;
		driver.dispose();
		expect(previewSurface.isReady(session)).toBe(false);
		expect(detachCalls).toBe(1);
		expect(mockCanvas.isRemoved()).toBe(true);
		expect(scopeSources.at(-1)).toBeNull();
	});

	test("MainThreadPreviewDriver preserves 3-slot native overlap handoff and non-overlap continuation", async () => {
		const gpuCanvas = createMockCanvas();
		const { wrapper, children } = createMockWrapper();
		const renderGate = new PreviewRenderGate();
		let activeSessionId: string | undefined;
		let currentTime = 4_000;
		let continuationCalls = 0;
		const thumbnailSurfaceStates: boolean[] = [];
		let finishedGates = 0;
		const pendingPresent = createPromiseResolvers<boolean>();
		let capturedOnSubmitted: (() => void) | undefined;

		const session = {
			surfaceKind: "offscreen-canvas",
			configureTracking: () => {},
			subscribeTrackingUpdates: () => ({ unsubscribe: () => {} }),
			subscribePanoramaPose: () => ({ unsubscribe: () => {} }),
			beginPreviewGate: async () => 1,
			finishPreviewGate: async () => {
				finishedGates++;
			},
			setPlaybackState: () => {},
			setThumbnailPreviewSurfaceActive: (active: boolean) => {
				thumbnailSurfaceStates.push(active);
			},
			detachSurface: async () => {},
			fail: () => {},
		} as unknown as WorkerSurfaceSession;

		const renderTree = {
			params: { projectId: "proj-1" },
		};
		const renderer = {
			width: 1920,
			height: 1080,
			fps: { numerator: 30, denominator: 1 },
			setPreviewSessionId: () => {},
			getOutputCanvas: () => gpuCanvas.canvas,
			prepareAsync: async () => ({
				frame: {
					width: 1920,
					height: 1080,
					clear: { color: [0, 0, 0, 1] },
					items: [
						{
							type: "layer",
							textureId: "front",
							transform: {
								centerX: 960,
								centerY: 540,
								width: 1920,
								height: 1080,
								rotationDegrees: 0,
								flipX: false,
								flipY: false,
							},
							opacity: 1,
							blendMode: "normal",
							effectPassGroups: [],
						},
					],
					time: 0,
				},
				textures: [
					{
						kind: "native-texture",
						id: "front",
						textureId: "video:front:frame:0",
						sourceTimestampSeconds: 0.1,
						width: 1920,
						height: 1080,
					},
				],
				diagnostics: [],
				audio: [],
				release: () => {},
			}),
			renderPrepared: (_prepared: unknown, onSubmitted?: () => void) => {
				capturedOnSubmitted = onSubmitted;
				return pendingPresent.promise;
			},
		} as unknown as CanvasRenderer;

		const editor = {
			getHeadlessSession: () => session,
			renderer: {
				isDegraded: false,
				contentRevision: "rev-1",
				renderVersion: 1,
				previewSurface: new WorkerPreviewSurfaceController(),
				panoramaSphere: {
					takeRequest: () => null,
					bindOwner: () => {},
					present: () => {},
					getRequest: () => null,
				},
				getPreviewRenderTree: () => renderTree,
				canPresentPreviewRenderTree: () => true,
				invalidate: () => {},
				recordPresentedSourceFrames: () => {},
			},
			playback: {
				getIsPlaying: () => true,
				getIsScrubbing: () => false,
				getCurrentTime: () => currentTime,
				syncPlaybackOrigin: () => {},
			},
			project: {
				getActive: () => ({
					metadata: { id: "proj-1" },
					settings: {
						fps: { numerator: 30, denominator: 1 },
					},
				}),
				getActiveOrNull: () => ({ metadata: { id: "proj-1" } }),
			},
		} as unknown as EditorCore;

		const host: PreviewDriverHost = {
			editor,
			width: 1920,
			height: 1080,
			renderGate,
			sphereCapture: {
				owns: () => false,
				release: async () => {},
				draw: async () => null,
				reusePreparedSourceTap: () => {},
			} as unknown as PanoramaSphereCapture,
			getActiveRenderer: () => renderer,
			getOrCreateDegradedCanvas: () => gpuCanvas.canvas,
			getDegradedCanvas: () => gpuCanvas.canvas,
			getDegradedCompositor: () => ({}) as Canvas2dPreviewCompositor,
			getSeekRevision: () => 0,
			isCurrentPreviewSession: (id) => activeSessionId === id,
			onPreviewSessionAttach: (id) => {
				activeSessionId = id;
			},
			onPreviewSessionRelease: (id) => {
				if (activeSessionId === id) activeSessionId = undefined;
			},
			recordPresentedFrames: () => {},
			onWorkerFallback: () => {},
			reportFallbackPresented: () => {},
			reportPreviewFailure: () => {},
			reportDeduplicatedError: () => {},
			scheduleContinuation: () => {
				continuationCalls++;
			},
		};

		const driver = new MainThreadPreviewDriver(
			"main-gpu",
			session,
			renderer,
			host,
			{
				compositor: {
					installed: { nativeGpu: true } as never,
					ensureGpuReady: async () => {},
					debugQueueSnapshot: () => null,
					releaseSurfaceProgramResources: async () => {},
				},
				scopes: {
					setWorkerSource: () => {},
					sourceRevision: () => 1,
				},
				transitions: {
					hasActiveAnimations: () => false,
					tickAnimations: () => {},
				},
				sampler: { tick: () => {} },
				createPreviewSessionId: () => "preview-native-1",
			},
		);

		expect(driver.mount(wrapper)).toBe(true);
		expect(children).toEqual([gpuCanvas.canvas]);
		expect(thumbnailSurfaceStates).toEqual([true]);

		const firstRender = driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "native",
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Single-layer timestamped native frame during playback enables overlap handoff.
		expect(typeof capturedOnSubmitted).toBe("function");
		// Before handoff, a second render cannot begin preparation.
		expect(renderGate.begin(3)).toBeNull();
		capturedOnSubmitted?.();
		// After handoff, a successor preparation can enter while delivery drains.
		const overlapLease = renderGate.begin(3);
		expect(overlapLease).not.toBeNull();
		if (overlapLease) renderGate.release(overlapLease);

		currentTime = 8_000;
		pendingPresent.resolve(true);
		await firstRender;

		// Overlap handoff suppresses redundant non-overlap continuation.
		expect(continuationCalls).toBe(0);
		expect(finishedGates).toBe(1);
		expect(gpuCanvas.canvas.style.opacity).toBe("1");

		driver.dispose();
		expect(thumbnailSurfaceStates).toEqual([true, false]);
		expect(gpuCanvas.isRemoved()).toBe(true);
	});

	test("MainThreadPreviewDriver skips redundant Worker preview gate RPCs during steady playback and re-arms on seek or pause", async () => {
		const gpuCanvas = createMockCanvas();
		const { wrapper } = createMockWrapper();
		const renderGate = new PreviewRenderGate();
		let activeSessionId: string | undefined;
		let currentTime = 0;
		let isPlaying = true;
		let seekRevision = 0;
		let beginGateCalls = 0;
		let finishGateCalls = 0;

		const session = {
			surfaceKind: "offscreen-canvas",
			configureTracking: () => {},
			subscribeTrackingUpdates: () => ({ unsubscribe: () => {} }),
			subscribePanoramaPose: () => ({ unsubscribe: () => {} }),
			beginPreviewGate: async () => ++beginGateCalls,
			finishPreviewGate: async () => {
				finishGateCalls++;
			},
			setPlaybackState: () => {},
			setThumbnailPreviewSurfaceActive: () => {},
			detachSurface: async () => {},
			fail: () => {},
		} as unknown as WorkerSurfaceSession;

		const renderTree = {
			params: { projectId: "proj-1" },
		};
		const renderer = {
			width: 1920,
			height: 1080,
			fps: { numerator: 30, denominator: 1 },
			setPreviewSessionId: () => {},
			getOutputCanvas: () => gpuCanvas.canvas,
			prepareAsync: async () => ({
				frame: {
					width: 1920,
					height: 1080,
					clear: { color: [0, 0, 0, 1] },
					items: [],
					time: currentTime / 1000,
				},
				textures: [],
				diagnostics: [],
				audio: [],
				release: () => {},
			}),
			renderPrepared: () => Promise.resolve(true),
		} as unknown as CanvasRenderer;

		const editor = {
			getHeadlessSession: () => session,
			renderer: {
				isDegraded: false,
				contentRevision: "rev-1",
				renderVersion: 1,
				previewSurface: new WorkerPreviewSurfaceController(),
				panoramaSphere: {
					takeRequest: () => null,
					bindOwner: () => {},
					present: () => {},
					getRequest: () => null,
				},
				getPreviewRenderTree: () => renderTree,
				canPresentPreviewRenderTree: () => true,
				invalidate: () => {},
				recordPresentedSourceFrames: () => {},
			},
			playback: {
				getIsPlaying: () => isPlaying,
				getIsScrubbing: () => false,
				getCurrentTime: () => currentTime,
				syncPlaybackOrigin: () => {},
			},
			project: {
				getActive: () => ({
					metadata: { id: "proj-1" },
					settings: {
						fps: { numerator: 30, denominator: 1 },
					},
				}),
				getActiveOrNull: () => ({ metadata: { id: "proj-1" } }),
			},
		} as unknown as EditorCore;

		const host: PreviewDriverHost = {
			editor,
			width: 1920,
			height: 1080,
			renderGate,
			sphereCapture: {
				owns: () => false,
				release: async () => {},
				draw: async () => null,
				reusePreparedSourceTap: () => {},
			} as unknown as PanoramaSphereCapture,
			getActiveRenderer: () => renderer,
			getOrCreateDegradedCanvas: () => gpuCanvas.canvas,
			getDegradedCanvas: () => gpuCanvas.canvas,
			getDegradedCompositor: () => ({}) as Canvas2dPreviewCompositor,
			getSeekRevision: () => seekRevision,
			isCurrentPreviewSession: (id) => activeSessionId === id,
			onPreviewSessionAttach: (id) => {
				activeSessionId = id;
			},
			onPreviewSessionRelease: (id) => {
				if (activeSessionId === id) activeSessionId = undefined;
			},
			recordPresentedFrames: () => {},
			onWorkerFallback: () => {},
			reportFallbackPresented: () => {},
			reportPreviewFailure: () => {},
			reportDeduplicatedError: () => {},
			scheduleContinuation: () => {},
		};

		const driver = new MainThreadPreviewDriver(
			"main-gpu",
			session,
			renderer,
			host,
			{
				compositor: {
					installed: { nativeGpu: true } as never,
					ensureGpuReady: async () => {},
					debugQueueSnapshot: () => null,
					releaseSurfaceProgramResources: async () => {},
				},
				scopes: {
					setWorkerSource: () => {},
					sourceRevision: () => 1,
				},
				transitions: {
					hasActiveAnimations: () => false,
					tickAnimations: () => {},
				},
				sampler: { tick: () => {} },
				createPreviewSessionId: () => "preview-native-gate",
			},
		);

		expect(driver.mount(wrapper)).toBe(true);

		// Frame 1 acquires and settles the Worker preview gate.
		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "native",
		});
		expect(beginGateCalls).toBe(1);
		expect(finishGateCalls).toBe(1);

		// Steady playback frames 2 & 3 skip redundant main<->worker gate RPCs.
		currentTime = 4_000;
		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "native",
		});
		currentTime = 8_000;
		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "native",
		});
		expect(beginGateCalls).toBe(1);
		expect(finishGateCalls).toBe(1);

		// Seeking during playback re-arms the Worker gate once, then settles again.
		seekRevision = 1;
		currentTime = 20_000;
		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "native",
		});
		expect(beginGateCalls).toBe(2);
		expect(finishGateCalls).toBe(2);

		currentTime = 24_000;
		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "native",
		});
		expect(beginGateCalls).toBe(2);

		// Pausing re-arms the gate.
		isPlaying = false;
		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "native",
		});
		expect(beginGateCalls).toBe(3);

		// WebCodecs main-thread fallback retains per-frame gate synchronization unchanged.
		isPlaying = true;
		currentTime = 28_000;
		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "web",
		});
		currentTime = 32_000;
		await driver.renderFrame({
			lastFrameTime: 100_000,
			scopePanelVisible: false,
			decodeBackend: "web",
		});
		expect(beginGateCalls).toBe(5);
		expect(finishGateCalls).toBe(5);

		driver.dispose();
	});
});
