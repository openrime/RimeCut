import { projectCommittedProviderState } from "./provider-state";
import {
	HEADLESS_API_VERSION,
	normalizeProviderId,
	type CapabilityDescriptor,
	type ExportJob,
	type ExportJobRequest,
	type ExportJobStatus,
	type ExportProgressUpdate,
	type ExportResult,
	type HeadlessEngine,
	type HeadlessSession,
	type MediaHandle,
	type MediaSourceDescriptor,
	type ProjectCommand,
	type ProjectCommandResult,
	type TimelineEditCommand,
	type TimelineEditResult,
	type ProjectDocument,
	type RenderSurfaceDescriptor,
	type SelectProviderRequest,
	type SessionDescriptor,
	type SessionEvent,
	type SessionOpenOptions,
	type SessionRenderRequest,
	type SessionRenderResult,
	type SessionSubscription,
} from "@rimecut/api/headless";
import { getActiveProviderLease } from "@rimecut/api/headless/host";
import { type CompositorService, normalizeRenderError } from "@rimecut/api";
import {
	reportPanoramaRuntimeTelemetry,
	type PanoramaRuntimeTelemetry,
} from "@rimecut/panorama-contract";
import {
	evaluateWorkerFrame,
	initializeWorkerRenderRegistries,
	type WorkerPanoramaPreviewOverrides,
	type WorkerPreviewElementPatch,
} from "./worker-frame-evaluator";
import { collectSceneVideoInstances } from "@/services/renderer/scene-video-instances";
import {
	dispatchFramePresented,
	HostSceneResources,
} from "@/services/renderer/scene-frame-host";
import {
	PanoramaSphereCapture,
	closePanoramaSphereBitmap,
	type PanoramaSphereRequest,
	type PanoramaSphereResult,
} from "@/services/renderer/panorama-sphere-preview";
import { preparedSourceFrames } from "@/services/renderer/source-frame-observation";
import { HostTextureRasterizer } from "@/services/renderer/scene-rasterizer";
import {
	forceTrackingParams,
	TRACKING_FRAME_HEIGHT,
	TRACKING_FRAME_WIDTH,
} from "@/lib/tracking/tracking-frame-params";
import {
	extractPanoramaPose,
	type DirectTrackingPose,
} from "@rimecut/provider-panorama-direct";
import type { TScene } from "@/lib/timeline/types";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { WorkerCompositor } from "./worker-compositor";

import type { storageService as StorageService } from "@/services/storage/service";

// Pool/thumbnail recovery needs persistence; the handshake does not.
async function loadStoredMediaAsset(
	options: Parameters<typeof StorageService.loadMediaAsset>[0],
) {
	const { storageService } = await import("@/services/storage/service");
	return storageService.loadMediaAsset(options);
}
import type { MediaAsset } from "@/lib/media/types";
import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "@/services/renderer/compositor/types";
import {
	releaseNativeProducers,
	resumeNativeProducers,
	setNativeVideoInvokeExecutor,
} from "../../services/video-cache/native-producer";
import { setWorkerNativeBinaryInvoke } from "./worker-native-binary";
import {
	decodeBackendForCodecProvider,
	syncVideoCacheDecodeProvider,
	videoCache,
} from "../../services/video-cache/service";
import {
	pairReader,
	setWorkerExportMediaAssets,
	setWorkerExportFrameRuntimes,
} from "./worker-export-context";
import {
	clearWorkerExportPickedFileHandle,
	registerWorkerExportPickedFileHandle,
	takePendingExportPickedFileHandle,
} from "@/lib/export/picked-export-handles";
import { createExportAudioHost } from "./worker-export-audio";
import type { ExportAudioHostRequest } from "./worker-export-audio";
import {
	toPortablePreparedFrame,
	type PortablePreparedFrame,
} from "./portable-frame";
import { resolveTrackingProviderId } from "./tracking-provider-index";
import { WorkerMediaSource } from "./worker-media-source";
import {
	buildStabilizationPass,
	getStabilizerShaders,
	prepareBasicStabilization,
	prepareGyroFrame,
	releaseGyroSession,
	sampleSourcePose,
	setGyroSessionProviders,
} from "@rimecut/plugin-gyro-stabilizer/runtime";
import { gyroFilterProvider, gyroFusionProvider } from "@rimecut/provider-gyro";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import {
	createWorkerPanoramaContribution,
	createWorkerPanoramaPrepare,
	getWorkerPanoramaShaders,
} from "./worker-panorama-runtime";
import type { WorkerPanoramaProviders } from "./worker-panorama-provider";
import { PanoramaContinuity } from "@rimecut/plugin-panorama/runtime";
import {
	getRollingShutterCorrections,
	getStabilizationCorrection,
} from "@rimecut/plugin-gyro-stabilizer/runtime";
import {
	compositionSampler,
	decodingSampler,
	onnxSampler,
} from "@/lib/status-bar/raf-sampler";
import { setTrackingOnnxFrameNotifier } from "@rimecut/tracking-contract";
import type {
	TrackerUpdate,
	TrackerProvider,
} from "@rimecut/tracking-contract";
import {
	timelineTicksToTrackingFrame,
	WorkerTrackingController,
	type WorkerTrackingConfiguration,
} from "./worker-tracking-controller";
import type { WorkerGyroProviderModule } from "./worker-gyro-provider";
import { WorkerThumbnailController } from "./worker-thumbnail-controller";
import { createWorkerThumbnailStream } from "./worker-thumbnail-sampler";
import {
	preservesThumbnailAtlasForCapability,
	preservesThumbnailAtlasForProviderCommand,
} from "@/services/thumbnail-cache/worker-protocol";
import type {
	ThumbnailWorkerEvent,
	ThumbnailWorkerRequest,
} from "@/services/thumbnail-cache/worker-protocol";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import type {
	ScopeConfiguration,
	ScopeFrame,
	ScopeWorkerSource,
} from "@/services/scopes/types";
import { getScopeFrameCaptureId } from "@/services/scopes/scope-frame";
import { WorkerScopeController } from "./worker-scope-controller";

interface WorkerCompositorLike {
	initialize(): Promise<void>;
	provider(): CompositorService;
	render(
		frame: FrameDescriptor,
		textures: TextureUploadDescriptor[],
	): Promise<boolean>;
	captureLastFrameBitmap?(
		width: number,
		height: number,
	): Promise<CanvasImageSource | null>;
	captureScopes?(
		frame: FrameDescriptor,
		kindsMask: number,
	): Promise<ImageBitmap | null>;
	releaseScopes?(): Promise<void>;
	dispose(): Promise<void>;
}

type WorkerSurfaceRenderRequest = SessionRenderRequest & {
	readonly previewElementPatches?: readonly WorkerPreviewElementPatch[];
	readonly panoramaSphere?: PanoramaSphereRequest;
	readonly scopeRevision?: number;
};
type WorkerSurfaceRenderResult = SessionRenderResult & {
	readonly panoramaSphere?: PanoramaSphereResult<ImageBitmap> | null;
};
export type WorkerPanoramaSphereFrame = Readonly<{
	surfaceId: string;
	request: PanoramaSphereRequest;
	result: PanoramaSphereResult<ImageBitmap> | null;
}>;
type PanoramaSphereFrameMessage = WorkerPanoramaSphereFrame & {
	kind: "panorama-sphere-frame";
	sessionId: string;
};
type ScopeFrameMessage = ScopeFrame & {
	kind: "scope-frame";
	sessionId: string;
};

type Request = { id: number; method: string; payload?: unknown };
type Response = {
	kind: "response";
	id: number;
	ok: boolean;
	value?: unknown;
	error?: unknown;
} & (
	| { thumbnailFrame?: never }
	| {
			ok: true;
			thumbnailFrame: true;
			value: Extract<ThumbnailWorkerEvent, { type: "frame" }>;
	  }
);
type EventMessage = {
	kind: "event";
	sessionId: string;
	event: SessionEvent;
};
type ExportProgressMessage = {
	kind: "export-progress";
	sessionId: string;
	update: ExportProgressUpdate;
};
type RuntimeFpsMessage = {
	kind: "runtime-fps";
	metric: "decoder" | "composition" | "onnx";
	fps: number;
};
type PanoramaRuntimeTelemetryMessage = {
	kind: "panorama-runtime-telemetry";
	telemetry: PanoramaRuntimeTelemetry;
};
type TrackingUpdatesMessage = {
	kind: "tracking-updates";
	sessionId: string;
	updates: readonly TrackerUpdate[];
};

type NativeInvokeRequest = {
	kind: "native-invoke-request";
	id: number;
	pluginId: string;
	command: string;
	/** Binary plugin ABI (`invokeNativeBinary`); JSON ABI when absent. */
	binary?: boolean;
	payload?: unknown;
};
type NativeInvokeResponse = {
	kind: "native-invoke-response";
	id: number;
	ok: boolean;
	value?: unknown;
	error?: unknown;
};
type PanoramaPoseMessage = {
	kind: "panorama-pose";
	sessionId: string;
	frame: number;
	/** Pose of the forced-ERP tracking leg; `null` when no panorama pass rendered. */
	pose: DirectTrackingPose | null;
};

/** Per-frame panorama pose update from the render worker. */
export type WorkerPanoramaPoseUpdate = Readonly<{
	frame: number;
	pose: DirectTrackingPose | null;
}>;
type WorkerMessage =
	| Response
	| EventMessage
	| ExportProgressMessage
	| RuntimeFpsMessage
	| PanoramaRuntimeTelemetryMessage
	| TrackingUpdatesMessage
	| PanoramaPoseMessage
	| PanoramaSphereFrameMessage
	| ScopeFrameMessage
	| NativeInvokeRequest
	| NativeInvokeResponse
	| ExportAudioHostRequest;
export interface HeadlessWorkerScope {
	onmessage:
		| ((
				event: MessageEvent<
					Request | NativeInvokeRequest | NativeInvokeResponse
				>,
		  ) => void)
		| null;
	postMessage(message: WorkerMessage, transfer?: Transferable[]): void;
}

export interface HeadlessWorkerHandlerOptions {
	readonly createCompositor?: (
		surface: RenderSurfaceDescriptor,
		canvas: OffscreenCanvas,
	) => WorkerCompositorLike | Promise<WorkerCompositorLike>;
	readonly runtimeFpsSamplers?: {
		readonly decoder: Pick<typeof decodingSampler, "getFps" | "subscribe">;
		readonly composition: Pick<
			typeof compositionSampler,
			"getFps" | "subscribe"
		>;
		readonly onnx?: Pick<typeof onnxSampler, "getFps" | "subscribe" | "tick">;
	};
	readonly gyroProviderModule?: WorkerGyroProviderModule;
	/** Loaded Worker-safe panorama providers; absent in unit scopes. */
	readonly panoramaProviderModule?: WorkerPanoramaProviders;
	/**
	 * Optional async portable-frame preparation. The native Worker host
	 * supplies this to upload host-only bitmaps through its relay; without it
	 * only data-only recipes can cross the IPC boundary.
	 */
	readonly preparePortableFrame?: (
		frame: FrameDescriptor,
		textures: readonly TextureUploadDescriptor[],
		context: { readonly sessionId: string },
	) => Promise<PortablePreparedFrame>;
	readonly disposePortableFrame?: (sessionId: string) => Promise<void>;
	/** Install the worker→main-thread native codec bridge. Only the real
	 * worker bootstrap passes true; unit-test scopes have no main thread. */
	readonly enableNativeCodecBridge?: boolean;
}

export function createHeadlessWorkerHandler(
	scope: HeadlessWorkerScope,
	engine: HeadlessEngine,
	options: HeadlessWorkerHandlerOptions = {},
): () => Promise<void> {
	const sessions = new Map<string, HeadlessSession>();
	const sessionSnapshots = new Map<string, ProjectDocument>();
	const inFlightSessionSnapshots = new Map<string, Promise<ProjectDocument>>();
	const sessionSubscriptions = new Map<string, SessionSubscription>();
	const sessionMediaIds = new Map<string, Set<string>>();
	const cacheAppliedSnapshot = (
		sessionId: string,
		result: ProjectCommandResult | TimelineEditResult,
	): void => {
		if (result.status === "applied") {
			sessionSnapshots.set(sessionId, result.document);
		}
	};
	const getSessionSnapshot = (
		sessionId: string,
		session: HeadlessSession,
	): Promise<ProjectDocument> => {
		const liveRevision = session.describe().revision;
		const cached = sessionSnapshots.get(sessionId);
		if (
			cached &&
			cached.revision.counter === liveRevision.counter &&
			cached.revision.hash === liveRevision.hash
		) {
			return Promise.resolve(cached);
		}
		const existing = inFlightSessionSnapshots.get(sessionId);
		if (existing) return existing;
		const request = session
			.snapshot()
			.then((snapshot) => {
				if (sessions.get(sessionId) === session) {
					const current = sessionSnapshots.get(sessionId);
					if (
						!current ||
						snapshot.revision.counter >= current.revision.counter
					) {
						sessionSnapshots.set(sessionId, snapshot);
					}
				}
				return snapshot;
			})
			.finally(() => {
				if (inFlightSessionSnapshots.get(sessionId) === request) {
					inFlightSessionSnapshots.delete(sessionId);
				}
			});
		inFlightSessionSnapshots.set(sessionId, request);
		return request;
	};
	const renderResources = new Map<
		string,
		{
			rasterizer: HostTextureRasterizer;
			preview: HostSceneResources;
			tracking: HostSceneResources;
			panoramaSphere: PanoramaSphereCapture;
		}
	>();
	const renderQueues = new Map<string, Promise<void>>();
	const thumbnails = new WorkerThumbnailController(
		async function* (sessionId, request, context) {
			await context.waitForIdle();
			const owner = requireSession(sessions, sessionId);
			if (request.useRegisteredMedia) {
				// Persistence/structured-clone work stays off Main and outside first-frame work.
				const stored = await loadStoredMediaAsset({
					projectId: owner.describe().projectId,
					id: request.asset.id,
					forWorker: true,
					includeDisplayUrl: false,
				});
				context.signal.throwIfAborted();
				if (stored)
					request = {
						...request,
						asset: {
							...stored,
							source: request.asset.source,
							width: request.asset.width ?? stored.width,
							height: request.asset.height ?? stored.height,
							dimensionSpace:
								request.asset.dimensionSpace ?? stored.dimensionSpace,
							rotation: request.asset.rotation ?? stored.rotation,
						},
					};
			}
			yield* createWorkerThumbnailStream(request, {
				...context,
				providers: options.panoramaProviderModule,
				backend:
					decodeBackendForCodecProvider(
						owner.describe().providers["runtime.media.codec/v1"]?.providerId,
					) ?? undefined,
				nativeInvoke: nativeThumbnailInvoke,
			});
		},
	);
	let nativeThumbnailInvoke:
		| (<T>(pluginId: string, command: string, payload?: unknown) => Promise<T>)
		| undefined;
	/**
	 * Release a session's render surfaces. Provider teardown is enqueued by
	 * `HostSceneResources.dispose` and must settle BEFORE the caller tears the
	 * compositor down: a provider finalize still in flight publishes into the
	 * GPU namespaces this surface owns.
	 */
	const releaseRenderResources = async (sessionId: string): Promise<void> => {
		const resources = renderResources.get(sessionId);
		if (!resources) return;
		resources.rasterizer.free();
		resources.preview.dispose();
		resources.tracking.dispose();
		renderResources.delete(sessionId);
		await Promise.allSettled([
			resources.preview.whenDisposed(),
			resources.tracking.whenDisposed(),
			resources.panoramaSphere.release(),
		]);
	};
	const mediaRefCounts = new Map<string, number>();
	const retainMedia = (sessionId: string, mediaId: string): void => {
		const owned = sessionMediaIds.get(sessionId);
		if (!owned || owned.has(mediaId)) return;
		owned.add(mediaId);
		mediaRefCounts.set(mediaId, (mediaRefCounts.get(mediaId) ?? 0) + 1);
	};
	const releaseMedia = (sessionId: string, mediaId: string): void => {
		const owned = sessionMediaIds.get(sessionId);
		if (!owned?.delete(mediaId)) return;
		const remaining = (mediaRefCounts.get(mediaId) ?? 1) - 1;
		if (remaining > 0) {
			mediaRefCounts.set(mediaId, remaining);
			return;
		}
		mediaRefCounts.delete(mediaId);
		releaseGyroSession(mediaId);
		workerMediaSource.delete(mediaId);
	};

	/**
	 * A render can reference a pool asset whose `openMedia` has not landed yet
	 * (freeze-frame insert: storage save → document patch → preview render
	 * races the media-resource open). Pool bytes live in the same storage the
	 * openMedia path reads, so hydrate lazily instead of failing the frame.
	 */
	const ensurePoolAsset = async (
		sessionId: string,
		source: { kind: string; locator: string; mediaId: string },
	): Promise<MediaAsset | null> => {
		if (source.kind !== "pool") return null;
		const separator = source.locator.indexOf("/");
		if (separator < 1) return null;
		// Worker context: main-thread-only Tauri IPC (prepareWorkerSource,
		// convertFileSrc) would throw "window is not defined" here.
		const asset = await loadStoredMediaAsset({
			projectId: source.locator.slice(0, separator),
			id: source.locator.slice(separator + 1),
			forWorker: true,
		});
		if (!asset) return null;
		// Native-path displays need the main thread's asset URL; those media
		// flow through openMedia with a locator. Only file-backed pool bytes
		// (freeze-frame PNGs) hydrate here.
		if (asset.source.kind !== "file") return null;
		workerMediaSource.set({ ...asset, id: source.mediaId });
		retainMedia(sessionId, source.mediaId);
		return asset;
	};
	const jobs = new Map<string, ExportJob>();
	const jobSessions = new Map<string, string>();
	const compositors = new Map<string, WorkerCompositorLike>();
	const scopeConfigurations = new Map<string, ScopeConfiguration>();
	const scopeControllers = new Map<
		string,
		WorkerScopeController<FrameDescriptor>
	>();
	let scopeEpoch = 0;
	const scopeEpochs = new Map<string, number>();
	const releaseScopeController = async (key: string): Promise<void> => {
		const controller = scopeControllers.get(key);
		scopeControllers.delete(key);
		scopeEpochs.delete(key);
		await controller?.dispose();
	};
	const scopeControllerFor = (
		sessionId: string,
		surfaceId: string,
		compositor: WorkerCompositorLike,
	) => {
		const key = `${sessionId}:${surfaceId}`;
		let controller = scopeControllers.get(key);
		if (!controller) {
			const resourceEpoch = ++scopeEpoch;
			scopeEpochs.set(key, resourceEpoch);
			controller = new WorkerScopeController<FrameDescriptor>(
				(frame, mask) =>
					compositor.captureScopes?.(frame, mask) ?? Promise.resolve(null),
				(result) =>
					scope.postMessage(
						{
							kind: "scope-frame",
							sessionId,
							surfaceId,
							resourceEpoch,
							...result,
						},
						[result.bitmap],
					),
				() => compositor.releaseScopes?.() ?? Promise.resolve(),
				(error) => console.warn("[scopes] Worker capture failed", error),
			);
			controller.configure(
				scopeConfigurations.get(key) ?? {
					enabled: false,
					generation: 0,
					kindsMask: 0,
				},
			);
			scopeControllers.set(key, controller);
		}
		return controller;
	};
	const workerMediaSource = new WorkerMediaSource();
	// Surfaces whose offscreen canvas was transferred into this worker. Their
	// renders must always go through the worker-side compositor; a missing entry
	// in `compositors` is a lifecycle bug, not a downgrade opportunity.
	const offscreenSurfaces = new Set<string>();
	let activeExportJobId: string | null = null;
	const runtimeFpsSamplers = options.runtimeFpsSamplers ?? {
		decoder: decodingSampler,
		composition: compositionSampler,
		onnx: onnxSampler,
	};
	const runtimeFpsUnsubscribers: Array<() => void> = [];
	const runtimeFpsMetrics = runtimeFpsSamplers.onnx
		? (["decoder", "composition", "onnx"] as const)
		: (["decoder", "composition"] as const);
	for (const metric of runtimeFpsMetrics) {
		const sampler = runtimeFpsSamplers[metric];
		if (!sampler) continue;
		runtimeFpsUnsubscribers.push(
			sampler.subscribe(() => {
				scope.postMessage({
					kind: "runtime-fps",
					metric,
					fps: sampler.getFps(),
				});
			}),
		);
	}
	// Worker-side ONNX inference ticks this sampler; the loop above forwards
	// it to the main thread so the status bar shows real inference FPS.
	if (runtimeFpsSamplers.onnx) {
		setTrackingOnnxFrameNotifier(() => runtimeFpsSamplers.onnx?.tick());
	}
	const inFlightRenders = new Set<Promise<void>>();
	const trackingControllers = new Map<string, WorkerTrackingController>();
	initializeWorkerRenderRegistries();
	// The Worker resolves the same ordered candidate set as the main host.
	// Public-only builds select provider-gyro; Premium builds select their
	// primary provider without introducing a Public -> Premium dependency.
	const gyroProviderModule = options.gyroProviderModule;
	setGyroSessionProviders(
		gyroProviderModule?.providers ?? {
			fusion: gyroFusionProvider,
			filter: gyroFilterProvider,
		},
	);
	videoCache.attach(workerMediaSource);
	injectionDispatcher.unregisterFeature("worker-gyro-stabilizer");
	injectionDispatcher.register({
		featureId: "worker-gyro-stabilizer",
		point: "render.shaderRegister",
		handle: getStabilizerShaders,
	});
	injectionDispatcher.unregisterFeature("worker-panorama");
	injectionDispatcher.register({
		featureId: "worker-panorama",
		point: "render.shaderRegister",
		handle: () => getWorkerPanoramaShaders(panoramaProviders),
	});
	const gyroRuntime = {
		sampleSourcePose,
		async prepare(
			assetId: string,
			mediaAsset: Readonly<Record<string, unknown>>,
			params: Readonly<Record<string, unknown>>,
			timestampUs: number,
		) {
			await prepareBasicStabilization(assetId, mediaAsset, params);
			await prepareGyroFrame(assetId, timestampUs);
		},
		frameContribution: buildStabilizationPass,
	};
	const panoramaRuntimeHost = {
		supportsGpuPrograms: () => compositorHost.supportsStorageBuffers(),
		getNextPair: (mediaId: string, instanceKey: string, frontPtsUs: number) =>
			videoCache.getNextPreviewPair(mediaId, instanceKey, frontPtsUs),
		getRearFrame: (
			mediaId: string,
			timeSeconds: number,
			instanceKey?: string,
		) =>
			pairReader(instanceKey, videoCache).getDualFrameAtSync({
				mediaId,
				time: timeSeconds,
				instanceKey,
			}),
		getStabilizationCorrection,
		getRollingShutterCorrections,
	};
	const panoramaProviders = options.panoramaProviderModule;
	const panoramaRuntime = {
		frameContribution: (
			context: Parameters<typeof createWorkerPanoramaContribution>[0],
		) =>
			createWorkerPanoramaContribution(
				context,
				panoramaRuntimeHost,
				panoramaProviders,
			),
	};
	if (panoramaProviders) {
		const continuity = new PanoramaContinuity();
		const prepare = createWorkerPanoramaPrepare({
			providers: panoramaProviders,
			runtime: panoramaRuntimeHost,
			continuity,
			onResetInstance: async (mode, instanceKey, surfaceId) => {
				const runtime = panoramaProviders.modes.get(mode)?.runtime;
				if (!runtime) return;
				if (runtime.resetInstance) {
					await runtime.resetInstance(instanceKey, surfaceId);
					return;
				}
				await runtime.reset?.();
			},
		});
		injectionDispatcher.register({
			featureId: "worker-panorama",
			point: "render.prepareFrame",
			handle: async (ctx) => {
				await prepare(ctx);
			},
		});
		injectionDispatcher.register({
			featureId: "worker-panorama",
			point: "render.framePresented",
			handle: async (ctx) => {
				const mode = continuity.modeFor(ctx.instanceKey, ctx.surfaceId);
				if (mode === undefined) return;
				const runtime = panoramaProviders.modes.get(mode)?.runtime;
				if (!runtime?.onFramePresented || !runtime.stitchModes.includes(mode)) {
					return;
				}
				const submitPasses = ctx.submitPasses;
				await runtime.onFramePresented({
					instanceKey: ctx.instanceKey,
					surfaceId: ctx.surfaceId,
					frameIndex: ctx.frameIndex,
					sourcePtsUs: ctx.sourcePtsUs,
					requestedStitchMode: mode,
					presented: ctx.presented,
					...(submitPasses
						? {
								submitPasses: (passes) =>
									submitPasses(passes.map((pass) => ({ ...pass }))),
							}
						: {}),
				});
			},
		});
		injectionDispatcher.register({
			featureId: "worker-panorama",
			point: "render.surfaceDispose",
			handle: async (ctx) => {
				continuity.clearSurface(ctx.surfaceId);
				for (const { runtime } of panoramaProviders.modes.values()) {
					if (!runtime?.releaseSurface) continue;
					try {
						await runtime.releaseSurface(ctx.surfaceId);
					} catch (error) {
						console.warn("[panorama] Worker surface teardown failed:", error);
					}
				}
			},
		});
	}
	setWorkerExportFrameRuntimes({ gyroRuntime, panoramaRuntime });
	let surfaceLifecycleTail: Promise<void> = Promise.resolve();
	const runSurfaceLifecycle = async (
		operation: () => Promise<void>,
	): Promise<void> => {
		const run = surfaceLifecycleTail.then(operation, operation);
		surfaceLifecycleTail = run.catch(() => undefined);
		await run;
	};

	// Worker→main-thread native plugin bridge. The worker posts a
	// NativeInvokeRequest; the main-thread engine owner executes it via the
	// installed native plugin host and posts NativeInvokeResponse back.
	const nativeInvokePending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (reason?: unknown) => void }
	>();
	const handleNativeInvokeResponse = (message: NativeInvokeResponse) => {
		const entry = nativeInvokePending.get(message.id);
		if (!entry) return;
		nativeInvokePending.delete(message.id);
		if (message.ok) entry.resolve(message.value);
		else
			entry.reject(new Error(String(message.error ?? "native invoke failed")));
	};
	let nextNativeInvokeId = 1;
	if (options.enableNativeCodecBridge) {
		nativeThumbnailInvoke = <T>(
			_pluginId: string,
			_command: string,
			_payload?: unknown,
		): Promise<T> => {
			const id = nextNativeInvokeId++;
			const { promise, resolve, reject } = Promise.withResolvers<T>();
			// A dead main thread (worker terminating mid-request, or a
			// stale executor left by a disposed test scope) would otherwise
			// leave this pending forever and hang the decoder pipeline.
			const timeout = setTimeout(() => {
				nativeInvokePending.delete(id);
				reject(new Error("native plugin invoke timed out"));
			}, 10_000);
			nativeInvokePending.set(id, {
				resolve: (value: unknown) => {
					clearTimeout(timeout);
					resolve(value as T);
				},
				reject: (reason?: unknown) => {
					clearTimeout(timeout);
					reject(reason);
				},
			});
			scope.postMessage({
				kind: "native-invoke-request",
				id,
				pluginId: _pluginId,
				command: _command,
				payload: _payload,
			});
			return promise;
		};
		setNativeVideoInvokeExecutor(nativeThumbnailInvoke);
		setWorkerNativeBinaryInvoke((pluginId, command, payload) => {
			const id = nextNativeInvokeId++;
			const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
			const timeout = setTimeout(() => {
				nativeInvokePending.delete(id);
				reject(new Error("native plugin binary invoke timed out"));
			}, 10_000);
			nativeInvokePending.set(id, {
				resolve: (value: unknown) => {
					clearTimeout(timeout);
					resolve(value as Uint8Array);
				},
				reject: (reason?: unknown) => {
					clearTimeout(timeout);
					reject(reason);
				},
			});
			scope.postMessage({
				kind: "native-invoke-request",
				id,
				pluginId,
				command,
				binary: true,
				payload,
			});
			return promise;
		});
	}
	const sourceInvoke = nativeThumbnailInvoke;
	mediaInputSourceAdapter.setWorkerInvoke?.(
		sourceInvoke
			? <T>(command: string, payload?: Record<string, unknown>) =>
					sourceInvoke<T>("host-media-source", command, payload)
			: null,
	);
	const refreshCompositorHost = async (): Promise<void> => {
		// Keep the Worker on its relative graph; Tauri aliases this host differently.
		const { compositorHost } = await import(
			"@/services/renderer/compositor/compositor-host"
		);
		const remaining = [...compositors.values()].at(-1);
		if (remaining) compositorHost.install(remaining.provider());
		else compositorHost.reset();
	};

	scope.onmessage = async (event) => {
		const message = event.data;
		if (
			typeof message === "object" &&
			message !== null &&
			"kind" in message &&
			message.kind === "native-invoke-response"
		) {
			handleNativeInvokeResponse(message);
			return;
		}
		const request = event.data as Request;
		if ("kind" in request && request.kind === "export-audio-response") return;
		try {
			let value: unknown;
			switch (request.method) {
				case "listCapabilities": {
					value = engine.listCapabilities();
					break;
				}
				case "openSession": {
					const options = request.payload as SessionOpenOptions;
					const session = await engine.openSession(options);
					const descriptor = session.describe();
					// The provider set that actually activated is the authority
					// for the preview pipeline; a fallback must not leave the
					// preview on the authored (unavailable) codec.
					syncVideoCacheDecodeProvider(
						descriptor.providers["runtime.media.codec/v1"]?.providerId,
					);
					const sessionId = descriptor.sessionId;
					sessions.set(sessionId, session);
					thumbnails.openSession(sessionId);
					sessionSubscriptions.set(
						sessionId,
						session.subscribe((sessionEvent) => {
							if (sessionEvent.type === "project-patched") {
								const cached = sessionSnapshots.get(sessionId);
								if (
									cached &&
									(sessionEvent.revision.counter > cached.revision.counter ||
										(sessionEvent.revision.counter ===
											cached.revision.counter &&
											sessionEvent.revision.hash !== cached.revision.hash))
								) {
									sessionSnapshots.delete(sessionId);
								}
								if (
									sessionEvent.patch.ops.some((op) =>
										/^\/(scenes|currentSceneId|renderSettings)(\/|$)/.test(
											op.path,
										),
									)
								) {
									thumbnails.expectPreview(sessionId, true);
								}
							}
							scope.postMessage({
								kind: "event",
								sessionId,
								event: sessionEvent,
							});
						}),
					);
					sessionMediaIds.set(sessionId, new Set());
					renderResources.set(sessionId, {
						rasterizer: new HostTextureRasterizer(),
						preview: new HostSceneResources(),
						tracking: new HostSceneResources(),
						panoramaSphere: new PanoramaSphereCapture(),
					});
					value = descriptor;
					break;
				}
				case "snapshot": {
					const sessionId = request.payload as string;
					const session = requireSession(sessions, sessionId);
					const snapshot = await session.snapshot();
					if (sessions.get(sessionId) === session) {
						sessionSnapshots.set(sessionId, snapshot);
					}
					value = snapshot;
					break;
				}
				case "describe": {
					value = requireSession(
						sessions,
						request.payload as string,
					).describe();
					break;
				}
				case "attachSurface": {
					const payload = request.payload as {
						sessionId: string;
						surface: RenderSurfaceDescriptor;
						canvas?: OffscreenCanvas;
					};
					await requireSession(sessions, payload.sessionId).attachSurface(
						payload.surface,
					);
					if (payload.surface.surfaceId === "preview") {
						const previewResources = renderResources.get(
							payload.sessionId,
						)?.preview;
						if (previewResources)
							previewResources.previewSessionId =
								payload.surface.previewSessionId;
					}
					thumbnails.setSurface(
						payload.sessionId,
						payload.surface.surfaceId,
						true,
					);
					thumbnails.expectPreview(payload.sessionId, true);
					if (payload.canvas) {
						const canvas = payload.canvas;
						// Drain thumbnail streams using the previous or fallback
						// compositor before replacing the shared WASM runtime.
						await thumbnails.cancelStreams(payload.sessionId);
						// Compositor installs must land in main-thread message order.
						// The engine attach above already ran; serializing the map
						// mutation prevents a slow initialize() from racing a later
						// detach into deleting the freshly-installed compositor.
						await runSurfaceLifecycle(async () => {
							let compositor: WorkerCompositorLike | null = null;
							try {
								compositor = options.createCompositor
									? await options.createCompositor(payload.surface, canvas)
									: new WorkerCompositor(payload.surface, canvas);
								await compositor.initialize();
							} catch (error) {
								thumbnails.setSurface(
									payload.sessionId,
									payload.surface.surfaceId,
									false,
								);
								// Initialization can fail before this compositor enters the
								// ownership map. Detach alone cannot dispose that local object.
								const cleanupErrors: unknown[] = [];
								try {
									await compositor?.dispose();
								} catch (cleanupError) {
									cleanupErrors.push(cleanupError);
								}
								try {
									await requireSession(
										sessions,
										payload.sessionId,
									).detachSurface(payload.surface.surfaceId);
								} catch (cleanupError) {
									cleanupErrors.push(cleanupError);
								}
								if (cleanupErrors.length > 0) {
									throw new AggregateError(
										[error, ...cleanupErrors],
										"Worker surface initialization rollback failed",
									);
								}
								throw error;
							}
							const key = `${payload.sessionId}:${payload.surface.surfaceId}`;
							const previous = compositors.get(key);
							if (previous) {
								const captures = renderResources.get(payload.sessionId)?.preview
									.previewCaptures;
								captures?.cancel();
								await captures?.consume();
								await releaseScopeController(key);
								await previous.dispose();
							}
							compositorHost.install(compositor.provider());
							compositors.set(key, compositor);
							offscreenSurfaces.add(key);
							// A replaced compositor starts with an empty program store;
							// provider runtimes must not carry handles across it.
							if (previous) {
								await options.panoramaProviderModule?.resetRuntimes();
							}
						});
					}
					value = undefined;
					break;
				}
				case "detachSurface": {
					const payload = request.payload as {
						sessionId: string;
						surfaceId: string;
					};
					if (payload.surfaceId === "preview") {
						const captures = renderResources.get(payload.sessionId)?.preview
							.previewCaptures;
						captures?.cancel();
						await captures?.consume();
					}
					// Host file staging does not hold any of the surface's GPU resources.
					await thumbnails.cancelStreams(payload.sessionId);
					thumbnails.setSurface(payload.sessionId, payload.surfaceId, false);
					const detachedSession = requireSession(sessions, payload.sessionId);
					await detachedSession.detachSurface(payload.surfaceId);
					await runSurfaceLifecycle(async () => {
						const key = `${payload.sessionId}:${payload.surfaceId}`;
						const compositor = compositors.get(key);
						try {
							await releaseScopeController(key);
							await compositor?.dispose();
						} finally {
							compositors.delete(key);
							offscreenSurfaces.delete(key);
							await refreshCompositorHost();
							// The compositor that owned every provider's named GPU
							// resources is gone; a runtime that keeps its cached atlas
							// would emit references the next store cannot resolve.
							await options.panoramaProviderModule?.resetRuntimes();
							// Drain any orphaned Worker NativeProducer after leaving Web
							// preview for native decode, without touching WebCodecs caches
							// when the session remains on web decode.
							if (
								payload.surfaceId === "preview" &&
								offscreenSurfaces.size === 0 &&
								activeExportJobId === null &&
								[...trackingControllers.values()].every(
									(controller) => !controller.activeConfiguration,
								) &&
								decodeBackendForCodecProvider(
									detachedSession.describe().providers["runtime.media.codec/v1"]
										?.providerId,
								) === "native"
							) {
								try {
									await releaseNativeProducers();
								} finally {
									videoCache.clearAll();
									resumeNativeProducers();
								}
							}
						}
					});
					value = undefined;
					break;
				}
				case "openMedia": {
					const payload = request.payload as {
						sessionId: string;
						source: MediaSourceDescriptor;
					};
					value = await requireSession(sessions, payload.sessionId).openMedia(
						payload.source,
					);
					if (payload.source.kind === "pool") {
						const separator = payload.source.locator.indexOf("/");
						if (separator < 1)
							throw new Error("pool locator must be projectId/mediaId");
						const projectId = payload.source.locator.slice(0, separator);
						const mediaId = payload.source.locator.slice(separator + 1);
						const asset = await loadStoredMediaAsset({
							projectId,
							id: mediaId,
							forWorker: true,
						});
						if (!asset)
							throw new Error(
								`media asset not found: ${payload.source.locator}`,
							);
						const decodeStrategy = payload.source.telemetry?.decodeStrategy as
							| MediaAsset["decodeStrategy"]
							| undefined;
						workerMediaSource.set({
							...asset,
							id: payload.source.mediaId,
							decodeStrategy: decodeStrategy ?? asset.decodeStrategy,
						});
						retainMedia(payload.sessionId, payload.source.mediaId);
					} else if (
						["native-path", "app-container-path", "content-uri"].includes(
							payload.source.kind,
						)
					) {
						const metadata = payload.source.telemetry ?? {};
						workerMediaSource.set({
							...metadata,
							id: payload.source.mediaId,
							name:
								typeof metadata.name === "string"
									? metadata.name
									: payload.source.mediaId,
							type:
								metadata.type === "image" || metadata.type === "audio"
									? metadata.type
									: "video",
							url:
								metadata.type === "image" &&
								payload.source.kind !== "content-uri"
									? payload.source.locator
									: undefined,
							source:
								payload.source.kind === "content-uri"
									? {
											kind: "content-uri",
											uri: payload.source.locator,
											capabilityId: payload.source.locator,
											grantDisposition: "ephemeral",
											mimeType: payload.source.mimeType,
										}
									: { kind: payload.source.kind, path: payload.source.locator },
							size: typeof metadata.size === "number" ? metadata.size : 0,
							lastModified:
								typeof metadata.lastModified === "number"
									? metadata.lastModified
									: 0,
						} as MediaAsset);
						retainMedia(payload.sessionId, payload.source.mediaId);
					}
					break;
				}
				case "updateMediaMetadata": {
					const payload = request.payload as {
						sessionId: string;
						mediaId: string;
						metadata: Readonly<Record<string, unknown>>;
					};
					const asset = workerMediaSource.get(payload.mediaId);
					await requireSession(sessions, payload.sessionId).updateMediaMetadata(
						payload.mediaId,
						payload.metadata,
					);
					if (
						asset &&
						workerMediaSource.get(payload.mediaId) === asset &&
						sessionMediaIds.get(payload.sessionId)?.has(payload.mediaId)
					) {
						if (
							["gyro", "telemetryStatus", "telemetryFingerprint"].some(
								(key) =>
									Object.hasOwn(payload.metadata, key) &&
									JSON.stringify(payload.metadata[key]) !==
										JSON.stringify(asset[key]),
							)
						) {
							releaseGyroSession(payload.mediaId);
						}
						workerMediaSource.set({
							...asset,
							...payload.metadata,
							id: asset.id,
							source: asset.source,
							url: asset.url,
						});
					}
					value = undefined;
					break;
				}
				case "closeMedia": {
					const payload = request.payload as {
						sessionId: string;
						mediaId: string;
					};
					await thumbnails.cancelMedia(payload.sessionId, payload.mediaId);
					await requireSession(sessions, payload.sessionId).closeMedia(
						payload.mediaId,
					);
					releaseMedia(payload.sessionId, payload.mediaId);
					value = undefined;
					break;
				}
				case "releaseFrame": {
					const payload = request.payload as {
						sessionId: string;
						frameId: string;
					};
					await requireSession(sessions, payload.sessionId).releaseFrame(
						payload.frameId,
					);
					value = undefined;
					break;
				}
				case "selectProvider": {
					const payload = request.payload as {
						sessionId: string;
						request: SelectProviderRequest;
					};
					const captures = renderResources.get(payload.sessionId)?.preview
						.previewCaptures;
					captures?.cancel();
					await captures?.consume();
					await thumbnails.cancelMedia(payload.sessionId);

					const selectResult = await requireSession(
						sessions,
						payload.sessionId,
					).selectProvider(payload.request);
					cacheAppliedSnapshot(payload.sessionId, selectResult);
					value = selectResult;
					syncVideoCacheDecodeProvider(
						requireSession(sessions, payload.sessionId).describe().providers[
							"runtime.media.codec/v1"
						]?.providerId,
					);
					break;
				}
				case "configureTracking": {
					const payload = request.payload as {
						sessionId: string;
						configuration: WorkerTrackingConfiguration;
					};
					const session = requireSession(sessions, payload.sessionId);
					// Resolve the tracking provider that owns the algorithm through the
					// vendor-declared algorithm index (no name heuristics, AGENTS.md §6.1).
					// Legacy declarations may still surface historic ids; the
					// selection and lease guards compare canonical identities.
					const resolvedProviderId = resolveTrackingProviderId(
						payload.configuration.algorithm,
					);
					const providerId = resolvedProviderId
						? normalizeProviderId(resolvedProviderId)
						: undefined;
					if (!providerId) {
						throw new Error(
							`no tracking provider declares algorithm "${payload.configuration.algorithm}"`,
						);
					}
					// Only issue project.set-provider when the selection actually
					// changes. The command bumps the document revision and swaps the
					// provider lease (disposing + re-initializing the tracker, e.g. a
					// fresh ORT session); re-configures with the same algorithm must
					// stay a no-op or the host revision mirror desyncs and every
					// timeline transaction starts failing its expectedRevision check.
					// Re-select when the live identity differs OR the lease behind
					// the selection is missing: the descriptor reports live leases,
					// not authored pins, so a persisted provider that never acquired
					// still needs the set-provider command before tracking runs.
					const currentSelection =
						session.describe().providers["compute.tracking.track/v1"];
					const activeLease = getActiveProviderLease<TrackerProvider>(
						session,
						"compute.tracking.track/v1",
					);
					const leaseMatchesSelection =
						activeLease?.descriptor.providerId === providerId;
					if (
						currentSelection?.providerId !== providerId ||
						!leaseMatchesSelection
					) {
						const result = await session.selectProvider({
							capability: "compute.tracking.track/v1",
							selection: {
								providerId,
								capabilityVersion: "v1",
							},
						});
						// selectProvider returns ProjectCommandResult and does NOT
						// throw: a revision race (any concurrent command bumping the
						// document between our mirror read and the set-provider apply)
						// rejects the command without acquiring the lease. "unchanged"
						// is an idempotent replay and still fine; only "failed" means
						// the lease was never acquired.
						if (result.status === "failed") {
							throw new Error(
								`tracking provider selection rejected: ${result.status} ${
									result.error?.message ?? ""
								}`.trim(),
							);
						}
						cacheAppliedSnapshot(payload.sessionId, result);
						// Post-select guard: the set-provider command acquires and
						// binds the lease; surface a precise error if it somehow did
						// not, instead of the opaque controller-side failure.
						const bound =
							getActiveProviderLease<TrackerProvider>(
								session,
								"compute.tracking.track/v1",
							)?.descriptor.providerId === providerId;
						if (!bound) {
							throw new Error(
								`tracking provider "${providerId}" did not bind after selection`,
							);
						}
					}
					let controller = trackingControllers.get(payload.sessionId);
					if (!controller) {
						controller = new WorkerTrackingController(() => {
							const lease = getActiveProviderLease<TrackerProvider>(
								session,
								"compute.tracking.track/v1",
							);
							return lease?.implementation;
						});
						trackingControllers.set(payload.sessionId, controller);
					}
					await controller.configure(payload.configuration);
					value = undefined;
					break;
				}
				case "disposeTracking": {
					const sessionId = request.payload as string;
					const controller = trackingControllers.get(sessionId);
					if (controller) {
						await controller.disposeSettled();
						trackingControllers.delete(sessionId);
					}
					compositorHost.releaseIndependentNamespace(`__track:${sessionId}:`);
					value = undefined;
					break;
				}
				case "apply": {
					const payload = request.payload as {
						sessionId: string;
						command: ProjectCommand;
					};
					renderResources
						.get(payload.sessionId)
						?.preview.previewCaptures.cancel();
					if (
						payload.command.kind === "project.set-provider" ||
						payload.command.kind === "project.set-providers" ||
						payload.command.kind === "project.clear-provider"
					) {
						await thumbnails.cancelMedia(payload.sessionId);
					}
					const applyResult = await requireSession(
						sessions,
						payload.sessionId,
					).apply(payload.command);
					cacheAppliedSnapshot(payload.sessionId, applyResult);
					value = applyResult;
					syncVideoCacheDecodeProvider(
						requireSession(sessions, payload.sessionId).describe().providers[
							"runtime.media.codec/v1"
						]?.providerId,
					);
					break;
				}
				case "executeEdit": {
					const payload = request.payload as {
						sessionId: string;
						command: TimelineEditCommand;
					};
					renderResources
						.get(payload.sessionId)
						?.preview.previewCaptures.cancel();
					const editResult = await requireSession(
						sessions,
						payload.sessionId,
					).executeEdit(payload.command);
					cacheAppliedSnapshot(payload.sessionId, editResult);
					value = editResult;
					break;
				}
				case "undoEdit": {
					const payload = request.payload as { sessionId: string };
					renderResources
						.get(payload.sessionId)
						?.preview.previewCaptures.cancel();
					const undoResult = await requireSession(
						sessions,
						payload.sessionId,
					).undoEdit();
					cacheAppliedSnapshot(payload.sessionId, undoResult);
					value = undoResult;
					break;
				}
				case "redoEdit": {
					const payload = request.payload as { sessionId: string };
					renderResources
						.get(payload.sessionId)
						?.preview.previewCaptures.cancel();
					const redoResult = await requireSession(
						sessions,
						payload.sessionId,
					).redoEdit();
					cacheAppliedSnapshot(payload.sessionId, redoResult);
					value = redoResult;
					break;
				}
				case "beginEditGroup": {
					const payload = request.payload as {
						sessionId: string;
						label: string;
					};
					await requireSession(sessions, payload.sessionId).beginEditGroup(
						payload.label,
					);
					value = undefined;
					break;
				}
				case "endEditGroup": {
					const payload = request.payload as { sessionId: string };
					await requireSession(sessions, payload.sessionId).endEditGroup();
					value = undefined;
					break;
				}
				case "thumbnailPreviewExpected": {
					const payload = request.payload as { sessionId: string };
					requireSession(sessions, payload.sessionId);
					renderResources
						.get(payload.sessionId)
						?.preview.previewCaptures.cancel();
					thumbnails.expectPreview(payload.sessionId, true);
					break;
				}
				case "thumbnailPreviewSurface": {
					const payload = request.payload as {
						sessionId: string;
						active: boolean;
					};
					requireSession(sessions, payload.sessionId);
					thumbnails.setSurface(
						payload.sessionId,
						"main-thread-preview",
						payload.active,
					);
					if (payload.active) thumbnails.expectPreview(payload.sessionId, true);
					break;
				}
				case "thumbnailPreviewBegin": {
					const payload = request.payload as { sessionId: string };
					value = thumbnails.beginPreview(payload.sessionId);
					break;
				}
				case "thumbnailPreviewFinish": {
					const payload = request.payload as {
						sessionId: string;
						generation: number;
						settled: boolean;
					};
					thumbnails.finishPreview(
						payload.sessionId,
						payload.generation,
						payload.settled,
					);
					break;
				}
				case "thumbnailIdle": {
					const payload = request.payload as {
						sessionId: string;
						mediaId: string;
						hostId: string;
					};
					await thumbnails.waitForHostIdle(
						payload.sessionId,
						payload.mediaId,
						payload.hostId,
					);
					break;
				}
				case "thumbnailIdleRelease": {
					const payload = request.payload as {
						sessionId: string;
						hostId: string;
					};
					thumbnails.releaseHostIdle(payload.sessionId, payload.hostId);
					break;
				}
				case "thumbnailStart": {
					const payload = request.payload as {
						sessionId: string;
						request: ThumbnailWorkerRequest;
					};
					requireSession(sessions, payload.sessionId);
					let thumbnailRequest = payload.request;
					if (thumbnailRequest.useRegisteredMedia) {
						const asset = sessionMediaIds
							.get(payload.sessionId)
							?.has(thumbnailRequest.asset.id)
							? workerMediaSource.get(thumbnailRequest.asset.id)
							: undefined;
						if (!asset)
							throw new Error(
								"Thumbnail media is no longer registered in this session",
							);
						thumbnailRequest = { ...thumbnailRequest, asset };
					}
					value = thumbnails.start(payload.sessionId, thumbnailRequest);
					break;
				}
				case "thumbnailNext": {
					const payload = request.payload as {
						sessionId: string;
						jobId: string;
					};
					const result = await thumbnails.next(
						payload.sessionId,
						payload.jobId,
					);
					try {
						scope.postMessage(
							result.type === "frame"
								? {
										kind: "response",
										id: request.id,
										ok: true,
										value: result,
										thumbnailFrame: true,
									}
								: { kind: "response", id: request.id, ok: true, value: result },
							result.type === "frame" ? [result.bitmap] : [],
						);
					} catch (error) {
						if (result.type === "frame") result.bitmap.close();
						await thumbnails.cancel(payload.sessionId, payload.jobId);
						throw error;
					}
					return;
				}
				case "thumbnailCancel": {
					const payload = request.payload as {
						sessionId: string;
						jobId: string;
					};
					await thumbnails.cancel(payload.sessionId, payload.jobId);
					break;
				}
				case "thumbnailPlayback": {
					const payload = request.payload as {
						sessionId: string;
						active: boolean;
						awaiting?: boolean;
					};
					requireSession(sessions, payload.sessionId);
					thumbnails.setPlayback(payload.sessionId, payload.active);
					if (payload.awaiting !== undefined)
						thumbnails.expectPreview(payload.sessionId, payload.awaiting);
					break;
				}
				case "warmUp": {
					const payload = request.payload as {
						sessionId: string;
						mediaId: string;
						time: number;
						instanceKey?: string;
					};
					const session = requireSession(sessions, payload.sessionId);
					if (
						decodeBackendForCodecProvider(
							session.describe().providers["runtime.media.codec/v1"]
								?.providerId,
						) === "native"
					) {
						value = false;
						break;
					}
					const asset = workerMediaSource.get(payload.mediaId);
					if (!asset)
						throw new Error(`warmUp: unknown media ${payload.mediaId}`);
					const warmed = await videoCache.warmUp({
						mediaId: payload.mediaId,
						source: asset.source,
						time: payload.time,
						instanceKey: payload.instanceKey,
					});
					value = warmed;
					break;
				}
				case "configureScopes": {
					const payload = request.payload as ScopeConfiguration & {
						sessionId: string;
						surfaceId: string;
					};
					requireSession(sessions, payload.sessionId);
					if (
						!Number.isSafeInteger(payload.generation) ||
						payload.generation < 0 ||
						!Number.isInteger(payload.kindsMask) ||
						payload.kindsMask < 0 ||
						payload.kindsMask > 7
					)
						throw new Error("Invalid scope configuration");
					const key = `${payload.sessionId}:${payload.surfaceId}`;
					scopeConfigurations.set(key, {
						enabled: payload.enabled,
						generation: payload.generation,
						kindsMask: payload.kindsMask,
					});
					scopeControllers.get(key)?.configure(payload);
					break;
				}
				case "ackScopeFrame": {
					const payload = request.payload as {
						sessionId: string;
						surfaceId: string;
						generation: number;
						sequence: number;
						resourceEpoch: number;
					};
					const key = `${payload.sessionId}:${payload.surfaceId}`;
					if (scopeEpochs.get(key) === payload.resourceEpoch)
						scopeControllers
							.get(key)
							?.ack(payload.generation, payload.sequence);
					break;
				}
				case "releasePanoramaSphere": {
					const { sessionId, namespace } = request.payload as {
						sessionId: string;
						namespace: string;
					};
					await renderQueues.get(sessionId);
					await renderResources
						.get(sessionId)
						?.panoramaSphere.release(namespace);
					break;
				}
				case "render": {
					const payload = request.payload as WorkerSurfaceRenderRequest & {
						readonly playbackActive?: boolean;
						readonly scrubbing?: boolean;
						readonly explicitSeek?: boolean;
						readonly panoramaPreviewOverrides?: WorkerPanoramaPreviewOverrides;
						readonly previewElementPatches?: readonly WorkerPreviewElementPatch[];
						readonly decodeClockMediaId?: string;
						readonly decodeClockInstanceKey?: string;
					};
					const previewGeneration = thumbnails.beginPreview(payload.sessionId);
					thumbnails.setPlayback(
						payload.sessionId,
						payload.playbackActive === true || payload.scrubbing === true,
					);
					const { promise: renderDone, resolve: resolveRenderDone } =
						Promise.withResolvers<void>();
					const previousRender = renderQueues.get(payload.sessionId);
					renderQueues.set(payload.sessionId, renderDone);
					inFlightRenders.add(renderDone);
					await previousRender;
					let previewSettled = false;
					try {
						const session = requireSession(sessions, payload.sessionId);
						const resources = renderResources.get(payload.sessionId);
						if (!resources)
							throw new Error(
								"Worker Session render resources are unavailable",
							);
						videoCache.setScrubbing(payload.scrubbing === true);
						videoCache.setExplicitSeek(payload.explicitSeek === true);
						videoCache.setPlaybackActive(payload.playbackActive === true);
						if (activeExportJobId) {
							value = await session.render(payload);
							break;
						}
						// Offscreen "preview" belongs exclusively to web decode
						// (`shouldUseWorkerPreviewForScene`). During a web -> native
						// switch, the Worker Session commits the native codec lease and
						// emits `project-patched` before the main thread unmounts its
						// offscreen preview surface; skip that stale render so the Worker
						// never opens an orphaned NativeProducer or RGBA readback ring.
						if (
							payload.surfaceId === "preview" &&
							offscreenSurfaces.has(
								`${payload.sessionId}:${payload.surfaceId}`,
							) &&
							decodeBackendForCodecProvider(
								session.describe().providers["runtime.media.codec/v1"]
									?.providerId,
							) === "native"
						) {
							const descriptor = session.describe();
							value = {
								sessionId: payload.sessionId,
								surfaceId: payload.surfaceId,
								revision: descriptor.revision,
								frames: [],
								providers: descriptor.providers,
							} satisfies SessionRenderResult;
							break;
						}
						const document = await getSessionSnapshot(
							payload.sessionId,
							session,
						);
						const renderScene = document.scenes.find(
							(scene) => scene.sceneId === payload.sceneId,
						)?.payload as unknown as TScene | undefined;
						if (renderScene?.tracks?.main) {
							workerMediaSource.syncTimelineInstances(
								collectSceneVideoInstances(renderScene),
							);
						}
						const projectId = session.describe().projectId;
						// Snapshot-referenced media can be newer than `sources`
						// (freeze-frame insert patches the document, then renders
						// race the media-resource open). Hydrate both sets.
						const referencedIds = new Set<string>(
							payload.sources.map((source) => source.mediaId),
						);
						for (const track of renderScene
							? [renderScene.tracks.main, ...renderScene.tracks.overlay]
							: []) {
							for (const element of track.elements) {
								const mediaId = (element as { mediaId?: unknown }).mediaId;
								if (typeof mediaId === "string") referencedIds.add(mediaId);
							}
						}
						await Promise.all(
							[...referencedIds]
								.filter(
									(mediaId) => workerMediaSource.get(mediaId) === undefined,
								)
								.map((mediaId) =>
									ensurePoolAsset(payload.sessionId, {
										kind: "pool",
										locator: `${projectId}/${mediaId}`,
										mediaId,
									}),
								),
						);
						const assets = [...referencedIds]
							.map((mediaId) => workerMediaSource.get(mediaId))
							.filter((asset): asset is MediaAsset => asset !== undefined);
						const prepared = await evaluateWorkerFrame(
							document,
							payload,
							assets,
							{
								gyroRuntime,
								panoramaRuntime,
								panoramaPreviewOverrides:
									payload.surfaceId === "preview" &&
									!payload.playbackActive &&
									!payload.scrubbing
										? payload.panoramaPreviewOverrides
										: payload.panoramaPreviewOverrides?.map(
												([id, { inspection: _, ...camera }]) =>
													[id, camera] as const,
											),
								panoramaSphere: payload.panoramaSphere,
								panoramaOutputTapRequested:
									scopeConfigurations.get(
										`${payload.sessionId}:${payload.surfaceId}`,
									)?.enabled === true,
								rasterizer: resources.rasterizer,
								resources: resources.preview,
								previewCaptureKey:
									payload.surfaceId === "preview" &&
									offscreenSurfaces.has(
										`${payload.sessionId}:${payload.surfaceId}`,
									) &&
									payload.playbackActive &&
									!payload.scrubbing &&
									!payload.explicitSeek
										? JSON.stringify([
												payload.sceneId,
												document.revision.counter,
												payload.scopeRevision,
												payload.width,
												payload.height,
											])
										: undefined,
								runProgramPasses: (submission, textures) =>
									compositorHost.runProgramPasses(submission, textures),
							},
						);
						const surfaceKey = `${payload.sessionId}:${payload.surfaceId}`;
						const compositor = compositors.get(surfaceKey);
						// Only a render that reported presentation may publish new source
						// frames; a skipped render leaves the previous presented state
						// untouched instead of claiming pixels that never reached the
						// surface.
						let presented = false;
						try {
							if (compositor) {
								if (payload.panoramaSphere)
									resources.panoramaSphere.reusePreparedSourceTap(
										compositor.provider(),
										prepared.panoramaSphere,
									);
								scopeControllerFor(
									payload.sessionId,
									payload.surfaceId,
									compositor,
								).submit(prepared.frame, {
									sourceRevision:
										payload.scopeRevision ?? document.revision.counter,
									contentRevision: document.revision.counter,
									timeMicroseconds: payload.timeMicroseconds,
									sourceKind:
										getScopeFrameCaptureId(prepared.frame) ?? "output",
								});
								presented = await compositor.render(
									prepared.frame,
									prepared.textures,
								);
								// This surface has already presented the real Worker GPU
								// output. Calling the host render driver again would decode
								// the same scene on an unrelated native device and reject
								// Worker-owned pool media. No retained texture crosses back.
								value = {
									sessionId: payload.sessionId,
									surfaceId: payload.surfaceId,
									revision: document.revision,
									frames: [],
									providers: session.describe().providers,
								} satisfies SessionRenderResult;
							} else if (offscreenSurfaces.has(surfaceKey)) {
								// An offscreen-attached surface must own a live compositor;
								// falling through to IPC serialization would silently drop
								// GPU frames (the texture cannot cross the boundary) and
								// present as preview stutter. Surface lifecycle must have
								// removed this key explicitly before rendering may downgrade.
								throw new Error(
									`Surface ${surfaceKey} was offscreen-attached but its compositor is gone; preview render refused rather than downgrading to IPC`,
								);
							} else {
								const renderPayload = options.preparePortableFrame
									? await options.preparePortableFrame(
											prepared.frame,
											prepared.textures,
											{ sessionId: payload.sessionId },
										)
									: toPortablePreparedFrame(prepared.frame, prepared.textures);
								value = await session.render({
									...payload,
									renderPayload: renderPayload as unknown as Readonly<
										Record<string, unknown>
									>,
								});
								// A completed portable render is the presentation
								// path for this surface; an empty frame list still
								// clears stale observations.
								presented = true;
							}
							previewSettled = presented;

							if (presented && compositor && payload.panoramaSphere) {
								const sphereRequest = payload.panoramaSphere;
								void resources.panoramaSphere
									.draw(
										compositor.provider(),
										sphereRequest,
										prepared.panoramaSphere ?? null,
									)
									.then((capture) => {
										if (capture === undefined) return;
										if (!scope.onmessage || !sessions.has(payload.sessionId)) {
											closePanoramaSphereBitmap(capture?.bitmap);
											return;
										}
										let bitmap: ImageBitmap | undefined;
										if (
											capture &&
											typeof ImageBitmap !== "undefined" &&
											capture.bitmap instanceof ImageBitmap
										) {
											bitmap = capture.bitmap;
										} else {
											closePanoramaSphereBitmap(capture?.bitmap);
										}
										try {
											scope.postMessage(
												{
													kind: "panorama-sphere-frame",
													sessionId: payload.sessionId,
													surfaceId: payload.surfaceId,
													request: sphereRequest,
													result:
														bitmap && capture
															? { bitmap, fov: capture.fov }
															: null,
												},
												bitmap ? [bitmap] : [],
											);
										} catch (error) {
											bitmap?.close();
											console.warn(
												"[panorama-sphere] Worker frame post failed",
												error,
											);
										}
									});
							}
						} finally {
							// Presented feedback must observe the prepared frame plan,
							// which `release()` drops. Providers that adapt on the shown
							// result (Adaptive's temporal finalize) submit their passes
							// here; Direct registers no handler.
							dispatchFramePresented(prepared, presented, (submission) =>
								compositorHost.runProgramPasses(submission),
							);
							// The compositor upload and the portable IPC payload are both
							// complete; this tick's nested snapshots are dead.
							prepared.release();
						}
						if (presented) {
							value = {
								...(value as SessionRenderResult),
								sourceFrames: preparedSourceFrames(prepared),
								motionGaugeStatuses: prepared.motionGaugeStatuses,
							};
						}
						const trackingController = trackingControllers.get(
							payload.sessionId,
						);
						const trackingConfig = trackingController?.activeConfiguration;
						if (trackingController && trackingConfig) {
							let capturedPose: DirectTrackingPose | null = null;
							const forcedSource =
								async (): Promise<CanvasImageSource | null> => {
									if (!trackingConfig.panoramic) {
										return (
											(await compositor?.captureLastFrameBitmap?.(
												trackingConfig.canvasWidth,
												trackingConfig.canvasHeight,
											)) ?? null
										);
									}
									const sceneRef = document.scenes.find(
										(scene) => scene.sceneId === payload.sceneId,
									);
									if (!sceneRef) return null;
									const scene = sceneRef.payload as unknown as TScene;
									const forcedTracks = forceTrackingParams(
										scene.tracks,
										trackingConfig.mediaId,
										trackingConfig.elementId,
									);
									const forcedScene: TScene = {
										...scene,
										tracks: forcedTracks,
									};
									const forcedDoc: ProjectDocument = {
										...document,
										renderSettings: {
											background: document.renderSettings?.background ?? {
												type: "color",
												color: "#000000",
											},
											width: TRACKING_FRAME_WIDTH,
											height: TRACKING_FRAME_HEIGHT,
										},
										scenes: [{ ...sceneRef, payload: forcedScene as never }],
									};
									const forcedPayload: SessionRenderRequest = {
										...payload,
										width: TRACKING_FRAME_WIDTH,
										height: TRACKING_FRAME_HEIGHT,
									};
									const asset = assets.find(
										(candidate) => candidate.id === trackingConfig.mediaId,
									);
									if (!asset) return null;
									const prepared = await evaluateWorkerFrame(
										forcedDoc,
										forcedPayload,
										[asset],
										{
											gyroRuntime,
											panoramaRuntime,
											rasterizer: resources.rasterizer,
											resources: resources.tracking,
											runProgramPasses: (submission, textures) =>
												compositorHost.runProgramPasses(submission, textures),
										},
									);
									// The forced document contains only the tracked element,
									// so any panorama pass it produced belongs to that frame.
									const passes = prepared.frame.items.flatMap((item) =>
										item.type === "layer"
											? (item.preTransformPasses ?? [])
											: [],
									);
									capturedPose = extractPanoramaPose(passes);
									try {
										return await compositorHost.renderIndependentBitmap(
											prepared.frame,
											prepared.textures,
											{
												namespace: `__track:${payload.sessionId}:`,
												width: TRACKING_FRAME_WIDTH,
												height: TRACKING_FRAME_HEIGHT,
											},
										);
									} finally {
										// The returned bitmap is an independent copy; the
										// tracking tick's nested snapshots end here.
										prepared.release();
									}
								};
							const trackingTicks = Math.round(
								(payload.timeMicroseconds *
									trackingConfig.timelineTicksPerSecond) /
									1_000_000,
							);
							const trackingStep = trackingController.submit({
								frame: timelineTicksToTrackingFrame(
									trackingTicks,
									trackingConfig.frameRate,
									trackingConfig.timelineTicksPerSecond,
								),
								time: payload.timeMicroseconds / 1_000_000,
								getSource: forcedSource,
							});
							if (trackingStep) {
								void trackingStep.then((updates) => {
									if (updates.length === 0) return;
									if (trackingConfig.panoramic) {
										scope.postMessage({
											kind: "panorama-pose",
											sessionId: payload.sessionId,
											frame: timelineTicksToTrackingFrame(
												trackingTicks,
												trackingConfig.frameRate,
												trackingConfig.timelineTicksPerSecond,
											),
											pose: capturedPose,
										});
									}
									scope.postMessage({
										kind: "tracking-updates",
										sessionId: payload.sessionId,
										updates,
									});
								});
							}
						}
						// Fix 1b: report the decode clock position back so the main-thread
						// PlaybackManager can clamp the playhead while the worker decoder
						// lags (cold pipeline, seek, GC pause). Without this the worker
						// surface path has no decode limit at all and playback "runs dry".
						if (
							typeof payload.decodeClockMediaId === "string" &&
							value &&
							typeof value === "object"
						) {
							value = {
								...value,
								decodeHeldSourceSeconds: videoCache.getHeldFrameSourceSeconds(
									payload.decodeClockMediaId,
									payload.decodeClockInstanceKey,
								),
								decodeClockFeedEos: videoCache.isPipelineEos(
									payload.decodeClockMediaId,
									payload.decodeClockInstanceKey,
								),
							};
						}
					} catch (error) {
						previewSettled = true;
						throw error;
					} finally {
						thumbnails.finishPreview(
							payload.sessionId,
							previewGeneration,
							previewSettled,
						);
						resolveRenderDone();
						inFlightRenders.delete(renderDone);
						if (renderQueues.get(payload.sessionId) === renderDone)
							renderQueues.delete(payload.sessionId);
					}
					break;
				}
				case "exportResult": {
					const payload = request.payload as {
						sessionId: string;
						request: ExportJobRequest;
						saveTargetHandle?: FileSystemFileHandle;
					};
					// Never replace a live transport entry: that would orphan the
					// owning session's cancellation and result. Reject before any
					// export host IO or media snapshot is acquired.
					if (jobs.has(payload.request.jobId)) {
						const failed: ExportResult = {
							jobId: payload.request.jobId,
							status: "failed",
							error: {
								code: "export-failed",
								message: `export job already active: ${payload.request.jobId}`,
								detail: { jobId: payload.request.jobId },
							},
						};
						value = failed;
						break;
					}
					const session = requireSession(sessions, payload.sessionId);
					const previewCaptures = renderResources.get(payload.sessionId)
						?.preview.previewCaptures;
					previewCaptures?.cancel();
					const captureDrain = previewCaptures?.consume();
					const exportDocumentPromise = getSessionSnapshot(
						payload.sessionId,
						session,
					);
					setWorkerExportMediaAssets([...workerMediaSource.values()]);
					if (payload.saveTargetHandle) {
						registerWorkerExportPickedFileHandle(
							payload.request.jobId,
							payload.saveTargetHandle,
						);
					}
					const job = session.export(payload.request);
					jobs.set(payload.request.jobId, job);
					jobSessions.set(payload.request.jobId, payload.sessionId);
					activeExportJobId = payload.request.jobId;
					thumbnails.setExporting(true);
					const subscription = job.progress((update) =>
						scope.postMessage({
							kind: "export-progress",
							sessionId: payload.sessionId,
							update,
						}),
					);
					let releaseExportInstances: (() => void) | null = null;
					try {
						await Promise.allSettled([...inFlightRenders]);
						await captureDrain;
						const exportDocument = await exportDocumentPromise;
						const exportScene = exportDocument.scenes.find(
							(scene) => scene.sceneId === payload.request.sceneId,
						)?.payload as unknown as TScene | undefined;
						if (exportScene?.tracks?.main) {
							releaseExportInstances =
								workerMediaSource.retainTimelineInstances(
									`export:${payload.request.jobId}`,
									collectSceneVideoInstances(exportScene),
								);
						}
						value = await job.result();
					} finally {
						clearWorkerExportPickedFileHandle(payload.request.jobId);
						releaseExportInstances?.();
						subscription.unsubscribe();
						jobs.delete(payload.request.jobId);
						jobSessions.delete(payload.request.jobId);
						if (activeExportJobId === payload.request.jobId)
							activeExportJobId = null;
						thumbnails.setExporting(activeExportJobId !== null);
					}
					break;
				}
				case "exportCancel": {
					const jobId = request.payload as string;
					await jobs.get(jobId)?.cancel();
					value = undefined;
					break;
				}
				case "dispose": {
					const sessionId = request.payload as string;
					const disposedSession = requireSession(sessions, sessionId);
					await thumbnails.disposeSession(sessionId);
					sessions.delete(sessionId);
					sessionSnapshots.delete(sessionId);
					inFlightSessionSnapshots.delete(sessionId);
					let cleanupError: unknown;
					for (const [jobId, ownerSessionId] of jobSessions) {
						if (ownerSessionId === sessionId) await jobs.get(jobId)?.cancel();
					}
					await Promise.allSettled([...inFlightRenders]);
					await releaseRenderResources(sessionId);
					for (const mediaId of [...(sessionMediaIds.get(sessionId) ?? [])]) {
						releaseMedia(sessionId, mediaId);
					}
					sessionMediaIds.delete(sessionId);
					const trackingController = trackingControllers.get(sessionId);
					if (trackingController) {
						await trackingController.disposeSettled();
						trackingControllers.delete(sessionId);
					}
					compositorHost.releaseIndependentNamespace(`__track:${sessionId}:`);
					// Compositor teardown joins the same serialized lifecycle so a
					// late attach initialize() cannot resurrect a disposed entry.
					let disposeCompositorsError: unknown;
					await runSurfaceLifecycle(async () => {
						for (const [key, compositor] of compositors) {
							if (!key.startsWith(`${sessionId}:`)) continue;
							try {
								await releaseScopeController(key);
								scopeConfigurations.delete(key);
								await compositor.dispose();
							} catch (error) {
								disposeCompositorsError ??= error;
							} finally {
								compositors.delete(key);
								offscreenSurfaces.delete(key);
							}
						}
						await refreshCompositorHost();
					});
					cleanupError ??= disposeCompositorsError;
					sessionSubscriptions.get(sessionId)?.unsubscribe();
					sessionSubscriptions.delete(sessionId);
					try {
						try {
							await options.disposePortableFrame?.(sessionId);
						} catch (error) {
							cleanupError ??= error;
						}
						await disposedSession.dispose();
					} catch (error) {
						cleanupError ??= error;
					} finally {
						sessions.delete(sessionId);
						if (sessions.size === 0) void releaseRetime();
					}
					if (cleanupError) throw cleanupError;
					value = undefined;
					break;
				}
				default:
					throw new Error(`unknown worker method ${request.method}`);
			}
			scope.postMessage({ kind: "response", id: request.id, ok: true, value });
		} catch (error) {
			const failure = normalizeRenderError(error);
			scope.postMessage({
				kind: "response",
				id: request.id,
				ok: false,
				error: failure.code === "frame-preparation-failed" ? failure : error,
			});
		}
	};
	// WKWebView cannot statically evaluate the retime module (rimecut-wasm
	// glue) inside the Worker bundle; a runtime import works.
	const retimePromise = import("@/lib/retime/resolve");
	const releaseRetime = () =>
		retimePromise.then((m) => m.releaseCompiledRetimeMappings());
	return async () => {
		sessionSnapshots.clear();
		inFlightSessionSnapshots.clear();
		await thumbnails.dispose();
		await Promise.allSettled([...inFlightRenders]);
		await Promise.allSettled(
			[...scopeControllers.keys()].map(releaseScopeController),
		);
		scopeConfigurations.clear();
		for (const sessionId of [...renderResources.keys()])
			await releaseRenderResources(sessionId);
		for (const unsubscribe of runtimeFpsUnsubscribers) unsubscribe();
		await gyroProviderModule?.dispose();
		await options.panoramaProviderModule?.dispose();
		await releaseRetime();
		mediaInputSourceAdapter.setWorkerInvoke?.(null);
		setNativeVideoInvokeExecutor(null);
		setWorkerNativeBinaryInvoke(null);
		setGyroSessionProviders(null);
		setWorkerExportFrameRuntimes({});
		scope.onmessage = null;
	};
}

function requireSession(
	sessions: Map<string, HeadlessSession>,
	id: string,
): HeadlessSession {
	const session = sessions.get(id);
	if (!session) throw new Error(`session not found: ${id}`);
	return session;
}

function nativeInvokeResponseTransferables(value: unknown): Transferable[] {
	if (value instanceof ArrayBuffer) {
		return value.byteLength > 0 ? [value] : [];
	}
	if (
		ArrayBuffer.isView(value) &&
		value.buffer instanceof ArrayBuffer &&
		value.byteOffset === 0 &&
		value.byteLength === value.buffer.byteLength &&
		value.byteLength > 0
	) {
		return [value.buffer];
	}
	return [];
}

interface WorkerPending {
	readonly method: string;
	readonly promise: Promise<unknown>;
	readonly resolve: (value: unknown) => void;
	readonly reject: (reason?: unknown) => void;
}

type WorkerCall = <T>(
	method: string,
	payload?: unknown,
	transfer?: Transferable[],
) => Promise<T>;

export interface WorkerSurfaceSession
	extends HeadlessSession,
		ScopeWorkerSource {
	readonly surfaceKind: "offscreen-canvas" | "native-texture";
	waitForThumbnailReady?(): Promise<void>;
	waitForThumbnailIdle(
		signal: AbortSignal,
		mediaId: string,
		hostId: string,
	): Promise<void>;
	releaseThumbnailIdle(hostId: string): Promise<void>;
	startThumbnailStream(request: ThumbnailWorkerRequest): Promise<string>;
	nextThumbnailStream(jobId: string): Promise<ThumbnailWorkerEvent>;
	cancelThumbnailStream(jobId: string): Promise<void>;
	subscribeThumbnailLifecycle(
		listener: (preserveAtlas: boolean) => void,
	): () => void;
	setThumbnailPreviewSurfaceActive(active: boolean): void;
	beginPreviewGate(): Promise<number>;
	finishPreviewGate(generation: number, settled: boolean): Promise<void>;
	expectPreview(): void;
	fail(error: Error): void;
	render(
		request: WorkerSurfaceRenderRequest,
	): Promise<WorkerSurfaceRenderResult>;
	releasePanoramaSphere(namespace: string): Promise<void>;
	subscribePanoramaSphereFrames?(
		listener: (frame: WorkerPanoramaSphereFrame) => void,
	): SessionSubscription;
	setPlaybackState(state: {
		readonly active: boolean;
		readonly scrubbing: boolean;
		readonly explicitSeek?: boolean;
	}): void;
	setPanoramaPreviewOverrides(
		overrides: ReadonlyMap<
			string,
			Partial<Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>>
		>,
	): void;
	setDecodeClockMediaId(mediaId: string | null, instanceKey?: string): void;
	getDecodeHeldSourceSeconds(
		mediaId: string,
		instanceKey?: string,
	): number | null;
	getDecodeClockFeedEos(mediaId: string, instanceKey?: string): boolean;

	attachOffscreenSurface(
		surface: RenderSurfaceDescriptor,
		canvas: OffscreenCanvas,
	): Promise<void>;
	warmUp(payload: {
		readonly mediaId: string;
		readonly time: number;
		readonly instanceKey?: string;
	}): Promise<boolean>;
	configureTracking(configuration: WorkerTrackingConfiguration): Promise<void>;
	disposeTracking(): Promise<void>;
	subscribeTrackingUpdates(
		listener: (updates: readonly TrackerUpdate[]) => void,
	): SessionSubscription;
	subscribePanoramaPose(
		listener: (update: WorkerPanoramaPoseUpdate) => void,
	): SessionSubscription;
}

export function isWorkerTrackingSession(
	session: HeadlessSession,
): session is WorkerSurfaceSession {
	return (
		"configureTracking" in session &&
		"subscribeTrackingUpdates" in session &&
		"subscribePanoramaPose" in session &&
		((session as WorkerSurfaceSession).surfaceKind === "offscreen-canvas" ||
			(session as WorkerSurfaceSession).surfaceKind === "native-texture")
	);
}
export async function createWorkerHeadlessEngine(
	worker: Worker,
	options: {
		/** Main-thread executor for worker→host native plugin invocations.
		 * Absent in web builds — the worker then rejects native invokes. */
		readonly nativeInvoke?: (
			pluginId: string,
			command: string,
			payload?: unknown,
		) => Promise<unknown>;
		/** Binary plugin ABI used by providers that ship a native solver. */
		readonly nativeInvokeBinary?: (
			pluginId: string,
			command: string,
			payload: Uint8Array,
		) => Promise<Uint8Array>;
	} = {},
): Promise<HeadlessEngine> {
	let nextId = 1;
	const pending = new Map<number, WorkerPending>();
	const sessions = new Map<string, WorkerSession>();
	let workerFailure: Error | null = null;
	const exportAudioHost = createExportAudioHost((response, transfer) =>
		worker.postMessage(response, transfer),
	);
	const failWorker = (error: Error) => {
		if (workerFailure) return;
		workerFailure = error;
		worker.terminate();
		void exportAudioHost.dispose();
		for (const entry of pending.values()) entry.reject(error);
		pending.clear();
		for (const session of sessions.values()) session.fail(error);
	};
	worker.onerror = (event) => {
		const location = event.filename
			? ` at ${event.filename}:${event.lineno}:${event.colno}`
			: "";
		const stack =
			event.error instanceof Error && event.error.stack
				? `\n${event.error.stack}`
				: "";
		failWorker(
			event.error instanceof Error
				? event.error
				: new Error(
						`${event.message || "Headless worker crashed"}${location}${stack}`,
					),
		);
	};
	worker.onmessageerror = () => {
		failWorker(new Error("Headless worker returned an invalid message"));
	};
	worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
		const message = event.data;
		if (message.kind === "export-audio") {
			void exportAudioHost.handle(message);
			return;
		}
		if (message.kind === "native-invoke-request") {
			const deliver = (execute: () => Promise<unknown>): void => {
				execute().then(
					(value) =>
						worker.postMessage(
							{
								kind: "native-invoke-response",
								id: message.id,
								ok: true,
								value,
							},
							nativeInvokeResponseTransferables(value),
						),
					(error) =>
						worker.postMessage({
							kind: "native-invoke-response",
							id: message.id,
							ok: false,
							error:
								error instanceof Error
									? error.message
									: String(error ?? "native invoke failed"),
						}),
				);
			};
			const rejectBridge = (reason: string): void => {
				worker.postMessage({
					kind: "native-invoke-response",
					id: message.id,
					ok: false,
					error: reason,
				});
			};
			if (message.binary === true) {
				const invokeBinary = options.nativeInvokeBinary;
				if (!invokeBinary) {
					rejectBridge("native plugin bridge is not installed on this host");
					return;
				}
				deliver(() =>
					invokeBinary(
						message.pluginId,
						message.command,
						message.payload as Uint8Array,
					),
				);
				return;
			}
			const invoke = options.nativeInvoke;
			if (!invoke) {
				rejectBridge("native plugin bridge is not installed on this host");
				return;
			}
			deliver(() => invoke(message.pluginId, message.command, message.payload));
			return;
		}
		if (message.kind === "event") {
			sessions.get(message.sessionId)?.emit(message.event);
			return;
		}
		if (message.kind === "export-progress") {
			sessions.get(message.sessionId)?.emitExportProgress(message.update);
			return;
		}
		if (message.kind === "runtime-fps") {
			const sampler =
				message.metric === "decoder"
					? decodingSampler
					: message.metric === "onnx"
						? onnxSampler
						: compositionSampler;
			sampler.report(message.fps);
			return;
		}
		if (message.kind === "panorama-runtime-telemetry") {
			reportPanoramaRuntimeTelemetry(message.telemetry);
			return;
		}
		if (message.kind === "panorama-pose") {
			sessions.get(message.sessionId)?.emitPanoramaPose({
				frame: message.frame,
				pose: message.pose,
			});
			return;
		}
		if (message.kind === "panorama-sphere-frame") {
			const session = sessions.get(message.sessionId);
			if (session)
				session.emitPanoramaSphereFrame({
					surfaceId: message.surfaceId,
					request: message.request,
					result: message.result,
				});
			else closePanoramaSphereBitmap(message.result?.bitmap);
			return;
		}
		if (message.kind === "scope-frame") {
			const session = sessions.get(message.sessionId);
			if (session) session.emitScopeFrame(message);
			else message.bitmap.close();
			return;
		}
		if (message.kind === "tracking-updates") {
			sessions.get(message.sessionId)?.emitTrackingUpdates(message.updates);
			return;
		}
		const entry = pending.get(message.id);
		if (!entry) {
			if (message.kind === "response" && message.thumbnailFrame)
				message.value.bitmap.close();
			else if (message.ok)
				closePanoramaSphereBitmap(
					(message.value as WorkerSurfaceRenderResult | undefined)
						?.panoramaSphere?.bitmap,
				);
			return;
		}
		pending.delete(message.id);
		if (message.ok) {
			if (entry.method === "listCapabilities") capabilitiesReady = true;
			entry.resolve(message.value);
		} else if (entry.method === "listCapabilities" && !capabilitiesReady) {
			const error =
				message.error instanceof Error
					? message.error
					: new Error(
							typeof message.error === "string"
								? message.error
								: String(
										(message.error as { message?: unknown } | null)?.message ??
											"Headless worker initialization failed",
									),
						);
			failWorker(error);
			// Preserve native structured diagnostics for the handshake caller;
			// the Error above is only the terminal cause for later requests.
			entry.reject(message.error ?? error);
		} else if (message.error instanceof Error) entry.reject(message.error);
		else if (
			message.error &&
			typeof message.error === "object" &&
			("code" in message.error || "message" in message.error)
		) {
			entry.reject(message.error);
		} else
			entry.reject(
				new Error(String(message.error ?? "Headless worker request failed")),
			);
	};
	const call: WorkerCall = <T>(
		method: string,
		payload?: unknown,
		transfer: Transferable[] = [],
	): Promise<T> => {
		if (workerFailure) return Promise.reject(workerFailure);
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const id = nextId++;
		pending.set(id, { method, promise, resolve, reject });
		try {
			worker.postMessage({ id, method, payload }, transfer);
		} catch (error) {
			pending.delete(id);
			reject(error);
		}
		return promise as Promise<T>;
	};
	let capabilitiesReady = false;
	const capabilities = await call<CapabilityDescriptor[]>("listCapabilities");
	const surfaceKind = capabilities.some(
		(entry) => entry.capability === "host.render.native-surface/v1",
	)
		? "native-texture"
		: "offscreen-canvas";
	return {
		apiVersion: HEADLESS_API_VERSION,
		async openSession(options) {
			const descriptor = await call<SessionDescriptor>("openSession", options);
			const session = new WorkerSession(descriptor, call, surfaceKind);
			sessions.set(descriptor.sessionId, session);
			return session;
		},
		listSessions: () =>
			[...sessions.values()].map((session) => session.describe()),
		listCapabilities: () =>
			capabilities.map((entry) => ({
				capability: entry.capability,
				providers: [...entry.providers],
			})),
	};
}

class WorkerSession implements HeadlessSession {
	private readonly exportProgressListeners = new Map<
		string,
		Set<(update: ExportProgressUpdate) => void>
	>();
	private readonly listeners = new Set<(event: SessionEvent) => void>();
	private readonly thumbnailMediaIds = new Set<string>();
	private readonly thumbnailLifecycle = new Set<
		(preserveAtlas: boolean) => void
	>();
	private readonly trackingListeners = new Set<
		(updates: readonly TrackerUpdate[]) => void
	>();
	private readonly panoramaPoseListeners = new Set<
		(update: WorkerPanoramaPoseUpdate) => void
	>();
	private scopeListener: ((frame: ScopeFrame) => void) | null = null;
	private panoramaSphereListener:
		| ((frame: WorkerPanoramaSphereFrame) => void)
		| null = null;
	private disposed = false;
	private descriptorValue: SessionDescriptor;
	private playbackState: {
		active: boolean;
		scrubbing: boolean;
		explicitSeek?: boolean;
	} = { active: false, scrubbing: false };
	private thumbnailPreviewSurfaceActive = false;
	private panoramaPreviewOverrides: WorkerPanoramaPreviewOverrides = [];
	private surfaceOperationTail = Promise.resolve();
	private providerOperationTail: Promise<void> | null = null;
	private pendingProviderOperations = 0;
	private decodeClockMediaId: string | null = null;
	private decodeClockInstanceKey: string | undefined;
	private decodeHeldSourceSeconds: number | null = null;
	private decodeClockFeedEos = false;

	constructor(
		descriptor: SessionDescriptor,
		private readonly call: WorkerCall,
		readonly surfaceKind: "offscreen-canvas" | "native-texture",
	) {
		this.descriptorValue = descriptor;
	}

	subscribeThumbnailLifecycle(
		listener: (preserveAtlas: boolean) => void,
	): () => void {
		this.thumbnailLifecycle.add(listener);
		return () => this.thumbnailLifecycle.delete(listener);
	}

	private invalidateThumbnails(preserveAtlas = false): void {
		for (const listener of [...this.thumbnailLifecycle])
			listener(preserveAtlas);
	}

	waitForThumbnailIdle(
		signal: AbortSignal,
		mediaId: string,
		hostId: string,
	): Promise<void> {
		this.assertLive();
		signal.throwIfAborted();
		return new Promise<void>((resolve, reject) => {
			const abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
			void this.call<void>("thumbnailIdle", {
				sessionId: this.descriptorValue.sessionId,
				mediaId,
				hostId,
			})
				.then(resolve, reject)
				.finally(() => signal.removeEventListener("abort", abort));
		});
	}

	releaseThumbnailIdle(hostId: string): Promise<void> {
		return this.call("thumbnailIdleRelease", {
			sessionId: this.descriptorValue.sessionId,
			hostId,
		});
	}

	waitForThumbnailReady(): Promise<void> {
		this.assertLive();
		const surface = this.surfaceOperationTail;
		const provider = this.providerOperationTail;
		const barrier = provider ? Promise.all([surface, provider]) : surface;
		return barrier.then(() => {
			this.assertLive();
			if (
				surface !== this.surfaceOperationTail ||
				(this.providerOperationTail !== null &&
					provider !== this.providerOperationTail)
			)
				return this.waitForThumbnailReady();
			return undefined;
		});
	}

	startThumbnailStream(request: ThumbnailWorkerRequest): Promise<string> {
		this.assertLive();
		const asset = request.asset;
		const useRegisteredMedia = this.thumbnailMediaIds.has(asset.id);
		const portable = useRegisteredMedia
			? {
					...request,
					useRegisteredMedia: true,
					asset: {
						id: asset.id,
						name: asset.name,
						type: asset.type,
						source: asset.source,
						size: asset.size,
						lastModified: asset.lastModified,
						width: asset.width,
						height: asset.height,
						dimensionSpace: asset.dimensionSpace,
						rotation: asset.rotation,
					},
				}
			: request;
		// A queued detach drains the old compositor's thumbnail jobs in the Worker,
		// and a provider switch swaps codec/GPU leases and refreshes the descriptor.
		// Send new jobs only after both queues settle.
		const run = (): Promise<string> => {
			this.assertLive();
			const surface = this.surfaceOperationTail;
			const provider = this.providerOperationTail;
			const barrier = provider ? Promise.all([surface, provider]) : surface;
			return barrier.then(() => {
				this.assertLive();
				if (
					surface !== this.surfaceOperationTail ||
					(this.providerOperationTail !== null &&
						provider !== this.providerOperationTail)
				)
					return run();
				return this.call<string>("thumbnailStart", {
					sessionId: this.descriptorValue.sessionId,
					request: portable,
				});
			});
		};
		return run();
	}

	nextThumbnailStream(jobId: string): Promise<ThumbnailWorkerEvent> {
		this.assertLive();
		return this.call("thumbnailNext", {
			sessionId: this.descriptorValue.sessionId,
			jobId,
		});
	}

	cancelThumbnailStream(jobId: string): Promise<void> {
		if (this.disposed) return Promise.resolve();
		return this.call("thumbnailCancel", {
			sessionId: this.descriptorValue.sessionId,
			jobId,
		});
	}

	expectPreview(): void {
		if (this.disposed) return;
		void this.call("thumbnailPreviewExpected", {
			sessionId: this.descriptorValue.sessionId,
		}).catch((error: unknown) =>
			this.fail(error instanceof Error ? error : new Error(String(error))),
		);
	}

	setThumbnailPreviewSurfaceActive(active: boolean): void {
		if (this.disposed || this.thumbnailPreviewSurfaceActive === active) return;
		this.thumbnailPreviewSurfaceActive = active;
		void this.call("thumbnailPreviewSurface", {
			sessionId: this.descriptorValue.sessionId,
			active,
		}).catch((error: unknown) =>
			this.fail(error instanceof Error ? error : new Error(String(error))),
		);
	}

	beginPreviewGate(): Promise<number> {
		this.assertLive();
		return this.call("thumbnailPreviewBegin", {
			sessionId: this.descriptorValue.sessionId,
		});
	}

	finishPreviewGate(generation: number, settled: boolean): Promise<void> {
		if (this.disposed) return Promise.resolve();
		return this.call("thumbnailPreviewFinish", {
			sessionId: this.descriptorValue.sessionId,
			generation,
			settled,
		});
	}

	fail(error: Error): void {
		this.emit({
			type: "error",
			error: { code: "host-transport-error", message: error.message },
		});
	}

	setPlaybackState(state: {
		readonly active: boolean;
		readonly scrubbing: boolean;
		readonly explicitSeek?: boolean;
	}): void {
		const changed =
			this.playbackState.active !== state.active ||
			this.playbackState.scrubbing !== state.scrubbing;
		this.playbackState = { ...state };
		if (!changed || this.disposed) return;
		void this.call("thumbnailPlayback", {
			sessionId: this.descriptorValue.sessionId,
			active: state.active || state.scrubbing,
		}).catch((error: unknown) =>
			this.fail(error instanceof Error ? error : new Error(String(error))),
		);
	}

	setDecodeClockMediaId(mediaId: string | null, instanceKey?: string): void {
		if (
			this.decodeClockMediaId === mediaId &&
			this.decodeClockInstanceKey === instanceKey
		)
			return;
		this.decodeClockMediaId = mediaId;
		this.decodeClockInstanceKey = instanceKey;
		this.decodeHeldSourceSeconds = null;
		this.decodeClockFeedEos = false;
	}

	getDecodeHeldSourceSeconds(
		mediaId: string,
		instanceKey?: string,
	): number | null {
		return this.decodeClockMediaId === mediaId &&
			this.decodeClockInstanceKey === instanceKey
			? this.decodeHeldSourceSeconds
			: null;
	}

	getDecodeClockFeedEos(mediaId: string, instanceKey?: string): boolean {
		return (
			this.decodeClockMediaId === mediaId &&
			this.decodeClockInstanceKey === instanceKey &&
			this.decodeClockFeedEos
		);
	}
	setPanoramaPreviewOverrides(
		overrides: ReadonlyMap<
			string,
			Partial<Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>>
		>,
	): void {
		this.panoramaPreviewOverrides = [...overrides.entries()];
	}

	attachSurface(surface: RenderSurfaceDescriptor): Promise<void> {
		this.assertLive();
		const run = this.enqueueSurfaceOperation(() =>
			this.call<void>("attachSurface", {
				sessionId: this.descriptorValue.sessionId,
				surface,
			}),
		);
		this.invalidateThumbnails(true);
		return run;
	}

	attachOffscreenSurface(
		surface: RenderSurfaceDescriptor,
		canvas: OffscreenCanvas,
	): Promise<void> {
		this.assertLive();
		const run = this.enqueueSurfaceOperation(() =>
			this.call<void>(
				"attachSurface",
				{ sessionId: this.descriptorValue.sessionId, surface, canvas },
				[canvas],
			),
		);
		this.invalidateThumbnails(true);
		return run;
	}

	detachSurface(surfaceId: string): Promise<void> {
		this.assertLive();
		const run = this.enqueueSurfaceOperation(() =>
			this.call<void>("detachSurface", {
				sessionId: this.descriptorValue.sessionId,
				surfaceId,
			}),
		);
		this.invalidateThumbnails(true);
		return run;
	}

	private enqueueSurfaceOperation(
		operation: () => Promise<void>,
	): Promise<void> {
		const run = this.surfaceOperationTail.then(operation);
		this.surfaceOperationTail = run.catch(() => undefined);
		return run;
	}

	private beginProviderOperation(): () => void {
		const gate = Promise.withResolvers<void>();
		this.pendingProviderOperations += 1;
		const previous = this.providerOperationTail;
		const next = (
			previous ? Promise.all([previous, gate.promise]) : gate.promise
		).then(() => undefined);
		this.providerOperationTail = next;
		return () => {
			gate.resolve();
			this.pendingProviderOperations -= 1;
			if (this.pendingProviderOperations === 0) {
				this.providerOperationTail = null;
			}
		};
	}

	describe(): SessionDescriptor {
		return this.descriptorValue;
	}

	snapshot(): Promise<ProjectDocument> {
		this.assertLive();
		return this.call<ProjectDocument>(
			"snapshot",
			this.descriptorValue.sessionId,
		);
	}

	async openMedia(source: MediaSourceDescriptor): Promise<MediaHandle> {
		this.assertLive();
		const handle = await this.call<MediaHandle>("openMedia", {
			sessionId: this.descriptorValue.sessionId,
			source,
		});
		this.thumbnailMediaIds.add(source.mediaId);
		return handle;
	}

	updateMediaMetadata(
		mediaId: string,
		metadata: Readonly<Record<string, unknown>>,
	): Promise<void> {
		this.assertLive();
		return this.call<void>("updateMediaMetadata", {
			sessionId: this.descriptorValue.sessionId,
			mediaId,
			metadata,
		});
	}

	async closeMedia(mediaId: string): Promise<void> {
		this.assertLive();
		await this.call<void>("closeMedia", {
			sessionId: this.descriptorValue.sessionId,
			mediaId,
		});
		this.thumbnailMediaIds.delete(mediaId);
	}

	releaseFrame(frameId: string): Promise<void> {
		this.assertLive();
		return this.call<void>("releaseFrame", {
			sessionId: this.descriptorValue.sessionId,
			frameId,
		});
	}

	async selectProvider(
		request: SelectProviderRequest,
	): Promise<ProjectCommandResult> {
		this.assertLive();
		const finishProviderOperation = this.beginProviderOperation();
		this.invalidateThumbnails(
			preservesThumbnailAtlasForCapability(request.capability),
		);
		try {
			const result = await this.call<ProjectCommandResult>("selectProvider", {
				sessionId: this.descriptorValue.sessionId,
				request,
			});
			this.updateDescriptor(result);
			if (result.status !== "failed" || result.error.detail?.committed === true)
				await this.refreshDescriptor();
			return result;
		} finally {
			finishProviderOperation();
		}
	}
	async apply(command: ProjectCommand): Promise<ProjectCommandResult> {
		this.assertLive();
		const isProviderCommand =
			command.kind === "project.set-provider" ||
			command.kind === "project.set-providers" ||
			command.kind === "project.clear-provider";
		const finishProviderOperation = isProviderCommand
			? this.beginProviderOperation()
			: null;
		if (isProviderCommand)
			this.invalidateThumbnails(
				preservesThumbnailAtlasForProviderCommand(command),
			);
		try {
			const result = await this.call<ProjectCommandResult>("apply", {
				sessionId: this.descriptorValue.sessionId,
				command,
			});
			this.updateDescriptor(result);
			if (
				(result.status !== "failed" ||
					result.error.detail?.committed === true) &&
				isProviderCommand
			) {
				await this.refreshDescriptor();
			}
			return result;
		} finally {
			finishProviderOperation?.();
		}
	}

	async executeEdit(command: TimelineEditCommand): Promise<TimelineEditResult> {
		this.assertLive();
		const result = await this.call<TimelineEditResult>("executeEdit", {
			sessionId: this.descriptorValue.sessionId,
			command,
		});
		this.updateDescriptor(result);
		return result;
	}

	async undoEdit(): Promise<TimelineEditResult> {
		this.assertLive();
		const result = await this.call<TimelineEditResult>("undoEdit", {
			sessionId: this.descriptorValue.sessionId,
		});
		this.updateDescriptor(result);
		return result;
	}

	async redoEdit(): Promise<TimelineEditResult> {
		this.assertLive();
		const result = await this.call<TimelineEditResult>("redoEdit", {
			sessionId: this.descriptorValue.sessionId,
		});
		this.updateDescriptor(result);
		return result;
	}

	async beginEditGroup(label: string): Promise<void> {
		this.assertLive();
		await this.call<unknown>("beginEditGroup", {
			sessionId: this.descriptorValue.sessionId,
			label,
		});
	}

	async endEditGroup(): Promise<void> {
		this.assertLive();
		await this.call<unknown>("endEditGroup", {
			sessionId: this.descriptorValue.sessionId,
		});
	}

	warmUp(payload: {
		readonly mediaId: string;
		readonly time: number;
		readonly instanceKey?: string;
	}): Promise<boolean> {
		this.assertLive();
		return this.call<boolean>("warmUp", {
			sessionId: this.descriptorValue.sessionId,
			...payload,
		});
	}

	releasePanoramaSphere(namespace: string): Promise<void> {
		if (this.disposed) return Promise.resolve();
		return this.call("releasePanoramaSphere", {
			sessionId: this.descriptorValue.sessionId,
			namespace,
		});
	}

	render(
		request: WorkerSurfaceRenderRequest,
	): Promise<WorkerSurfaceRenderResult> {
		this.assertLive();
		return this.call<
			WorkerSurfaceRenderResult & {
				decodeHeldSourceSeconds?: number | null;
				decodeClockFeedEos?: boolean;
			}
		>("render", {
			...request,
			playbackActive: this.playbackState.active,
			scrubbing: this.playbackState.scrubbing,
			explicitSeek: this.playbackState.explicitSeek === true,
			panoramaPreviewOverrides: this.panoramaPreviewOverrides,
			decodeClockMediaId: this.decodeClockMediaId ?? undefined,
			decodeClockInstanceKey: this.decodeClockInstanceKey,
		}).then((result) => {
			if (this.decodeClockMediaId !== null) {
				this.decodeHeldSourceSeconds =
					result.decodeHeldSourceSeconds ?? this.decodeHeldSourceSeconds;
				this.decodeClockFeedEos = result.decodeClockFeedEos === true;
			}
			return result;
		});
	}

	configureScopes(
		surfaceId: string,
		configuration: ScopeConfiguration,
	): Promise<void> {
		this.assertLive();
		return this.call<void>("configureScopes", {
			sessionId: this.descriptorValue.sessionId,
			surfaceId,
			...configuration,
		});
	}

	acknowledgeScopeFrame(
		surfaceId: string,
		generation: number,
		sequence: number,
		resourceEpoch: number,
	): void {
		if (this.disposed) return;
		void this.call<void>("ackScopeFrame", {
			sessionId: this.descriptorValue.sessionId,
			surfaceId,
			generation,
			sequence,
			resourceEpoch,
		}).catch(() => {});
	}

	subscribePanoramaSphereFrames(
		listener: (frame: WorkerPanoramaSphereFrame) => void,
	): SessionSubscription {
		this.assertLive();
		this.panoramaSphereListener = listener;
		return {
			unsubscribe: () => {
				if (this.panoramaSphereListener === listener) {
					this.panoramaSphereListener = null;
				}
			},
		};
	}

	emitPanoramaSphereFrame(frame: WorkerPanoramaSphereFrame): void {
		if (!this.disposed && this.panoramaSphereListener) {
			try {
				this.panoramaSphereListener(frame);
				return;
			} catch (error) {
				console.warn("[panorama-sphere] frame listener failed", error);
			}
		}
		closePanoramaSphereBitmap(frame.result?.bitmap);
	}

	subscribeScopeFrames(
		listener: (frame: ScopeFrame) => void,
	): SessionSubscription {
		this.assertLive();
		if (this.scopeListener)
			throw new Error("Scope frames already have a presentation owner");
		this.scopeListener = listener;
		return {
			unsubscribe: () => {
				if (this.scopeListener === listener) this.scopeListener = null;
			},
		};
	}

	emitScopeFrame(frame: ScopeFrame): void {
		if (!this.disposed && this.scopeListener) {
			try {
				this.scopeListener(frame);
				return;
			} catch (error) {
				console.warn("[scopes] frame listener failed", error);
			}
		}
		frame.bitmap.close();
		this.acknowledgeScopeFrame(
			frame.surfaceId,
			frame.generation,
			frame.sequence,
			frame.resourceEpoch,
		);
	}

	async configureTracking(
		configuration: WorkerTrackingConfiguration,
	): Promise<void> {
		this.assertLive();
		await this.call<void>("configureTracking", {
			sessionId: this.descriptorValue.sessionId,
			configuration,
		});
	}

	async disposeTracking(): Promise<void> {
		if (this.disposed) return;
		await this.call<void>("disposeTracking", this.descriptorValue.sessionId);
	}

	subscribeTrackingUpdates(
		listener: (updates: readonly TrackerUpdate[]) => void,
	): SessionSubscription {
		this.assertLive();
		this.trackingListeners.add(listener);
		return { unsubscribe: () => this.trackingListeners.delete(listener) };
	}

	subscribePanoramaPose(
		listener: (update: WorkerPanoramaPoseUpdate) => void,
	): SessionSubscription {
		this.assertLive();
		this.panoramaPoseListeners.add(listener);
		return { unsubscribe: () => this.panoramaPoseListeners.delete(listener) };
	}

	emitTrackingUpdates(updates: readonly TrackerUpdate[]): void {
		for (const listener of this.trackingListeners) listener(updates);
	}

	emitPanoramaPose(update: WorkerPanoramaPoseUpdate): void {
		for (const listener of this.panoramaPoseListeners) listener(update);
	}

	export(request: ExportJobRequest): ExportJob {
		this.assertLive();
		if (this.exportProgressListeners.has(request.jobId))
			throw new Error(`export job already active: ${request.jobId}`);
		const { signal, ...portableRequest } = request;
		let status: ExportJobStatus = "queued";
		let latest: ExportProgressUpdate | undefined;
		const listeners = new Set<(update: ExportProgressUpdate) => void>([
			(update) => {
				latest = update;
				status = update.status;
			},
		]);
		this.exportProgressListeners.set(request.jobId, listeners);
		const saveTargetHandle = takePendingExportPickedFileHandle(request.jobId);
		const resultPromise = this.call<ExportResult>("exportResult", {
			sessionId: this.descriptorValue.sessionId,
			request: portableRequest,
			...(saveTargetHandle ? { saveTargetHandle } : {}),
		})
			.then(
				(result) => {
					status = result.status;
					return result;
				},
				(error: unknown) => {
					status = "failed";
					throw error;
				},
			)
			.finally(() => {
				signal?.removeEventListener("abort", onAbort);
				this.exportProgressListeners.delete(request.jobId);
			});
		let cancellation: Promise<void> | null = null;
		const cancel = (): Promise<void> => {
			cancellation ??= (async () => {
				if (status === "queued" || status === "running")
					await this.call<void>("exportCancel", request.jobId);
				await resultPromise;
			})();
			return cancellation;
		};
		const onAbort = (): void => {
			void cancel().catch(() => undefined);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		return {
			jobId: request.jobId,
			get status() {
				return status;
			},
			cancel,
			progress: (listener) => {
				listeners.add(listener);
				if (latest) listener(latest);
				return { unsubscribe: () => listeners.delete(listener) };
			},
			result: () => resultPromise,
		};
	}

	subscribe(listener: (event: SessionEvent) => void): SessionSubscription {
		this.assertLive();
		this.listeners.add(listener);
		return { unsubscribe: () => this.listeners.delete(listener) };
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.emit({ type: "state-changed", next: "disposing" });
		this.listeners.clear();
		this.trackingListeners.clear();
		this.exportProgressListeners.clear();
		this.panoramaSphereListener = null;
		await this.call("dispose", this.descriptorValue.sessionId);
	}

	emit(event: SessionEvent): void {
		if (event.type === "state-changed")
			this.descriptorValue = { ...this.descriptorValue, state: event.next };
		// Worker-side commands (e.g. tracking provider selection) bump the
		// document revision out-of-band. Propagate it into the mirrored
		// descriptor so subsequent host commands keep a valid expectedRevision.
		if (event.type === "project-patched")
			this.descriptorValue = {
				...this.descriptorValue,
				revision: event.revision,
				...projectCommittedProviderState(this.descriptorValue, event.patch),
			};
		for (const listener of this.listeners) listener(event);
	}
	emitExportProgress(update: ExportProgressUpdate): void {
		for (const listener of this.exportProgressListeners.get(update.jobId) ?? [])
			listener(update);
	}

	private updateDescriptor(
		result: ProjectCommandResult | TimelineEditResult,
	): void {
		if (
			result.status !== "applied" ||
			result.nextRevision.counter < this.descriptorValue.revision.counter
		)
			return;
		// `providers` mirrors live lease identities, not authored picks; a
		// fallback makes `result.document.providers` differ from what executed.
		this.descriptorValue = {
			...this.descriptorValue,
			revision: result.nextRevision,
		};
	}

	/** Refresh actual lease identities; never silently keep stale execution state. */
	private async refreshDescriptor(): Promise<void> {
		try {
			this.descriptorValue = await this.call<SessionDescriptor>(
				"describe",
				this.descriptorValue.sessionId,
			);
		} catch (cause) {
			throw new Error(
				"Provider selection committed, but live descriptor refresh failed",
				{ cause },
			);
		}
	}

	private assertLive(): void {
		if (this.disposed) throw new Error("session-disposed");
	}
}

export type { WorkerTrackingConfiguration } from "./worker-tracking-controller";
