"use client";

import { isWorkerSurfaceSession } from "@/lib/headless/worker-surface-session";

import { acceptMotionGaugeStatuses } from "@/services/renderer/motion-gauge";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEditor } from "@/hooks/use-editor";
import { useRafLoop } from "@/hooks/use-raf-loop";
import { useContainerSize } from "@/hooks/use-container-size";
import { useFullscreen } from "@/hooks/use-fullscreen";
import { normalizeRenderError } from "@rimecut/api";
import { toast } from "sonner";
import {
	CanvasRenderer,
	presentPreparedFrame,
} from "@/services/renderer/canvas-renderer";
import { Canvas2dPreviewCompositor } from "@/services/renderer/canvas2d-preview-compositor";
import { isFatalCompositorError } from "@/services/renderer/compositor/guard-bindings";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import {
	isWorkerTrackingSession,
	type WorkerSurfaceSession,
} from "@/lib/headless/worker-adapter";
import { mediaAssetToRenderSourceDescriptor } from "@/lib/headless/media-source-adapter";
import type { RootNode } from "@/services/renderer/nodes/root-node";
import { videoCache } from "@/services/video-cache/service";
import { featureRegistry } from "@/lib/plugins/registry";
import { PreviewInteractionOverlay } from "./preview-interaction-overlay";
import { PixelMaskSelectionOverlay } from "./pixelmask-selection-overlay";
import { preparePixelMaskAssets } from "@/lib/pixelmask/prepare";
import {
	hasWorkerIncompatibleVisuals,
	shouldUseLegacyPreviewRenderer,
	shouldUseWorkerPreviewForScene,
} from "./render-routing";
import { setGaugeSnapshotInvalidator } from "@/lib/gauge/data-service";
import { BookmarkNoteOverlay } from "./bookmark-note-overlay";
import { GuideOverlay } from "./guide-overlay";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { usePreviewStore } from "@/stores/preview-store";
import { PreviewContextMenu } from "./context-menu";
import { PreviewToolbar } from "./toolbar";
import { ScopePanel } from "./scope-panel";
import { scopeService } from "@/services/scopes/scope-service";
import {
	PreviewViewportProvider,
	usePreviewViewportState,
} from "./preview-viewport";
import { previewSampler } from "@/lib/status-bar/raf-sampler";
import { completeHeadlessPreviewPresentation } from "@/services/renderer/headless-preview-presentation";
import {
	type PreviewInputRevision,
	matchesPreviewInputRevision,
	resolvePreviewRenderTime,
	shouldContinueWorkerPlayback,
	shouldRenderPreviewDuringExport,
} from "./preview-render-policy";
import {
	recordPreviewFrameAttempt,
	recordPreviewFramePresentation,
	recordPreviewQueueState,
} from "@/services/video-cache/preview-diagnostics";
import { preparedSourceFrames } from "@/services/renderer/source-frame-observation";
import {
	closePanoramaSphereBitmap,
	PanoramaSphereCapture,
} from "@/services/renderer/panorama-sphere-preview";
import { detachPreviewSurface } from "@/services/renderer/preview-surface-lifecycle";
import {
	PreviewRenderGate,
	canOverlapNativePreviewDelivery,
} from "@/services/renderer/preview-render-gate";
import { clearPanoramaRuntimeTelemetry } from "@rimecut/panorama-contract";
import { StaticEmaTelemetryOverlay } from "./static-ema-telemetry-overlay";
import { usePresentedSourceFrames } from "./use-presented-source-frames";

function usePreviewSize() {
	const canvasSize = useEditor(
		(e) => e.project.getActive()?.settings.canvasSize,
	);
	return {
		width: canvasSize?.width,
		height: canvasSize?.height,
	};
}

function normalizeWheelDelta({
	delta,
	deltaMode,
	pageSize,
}: {
	delta: number;
	deltaMode: number;
	pageSize: number;
}): number {
	if (deltaMode === WheelEvent.DOM_DELTA_LINE) {
		return delta * 16;
	}

	if (deltaMode === WheelEvent.DOM_DELTA_PAGE) {
		return delta * pageSize;
	}

	return delta;
}

import { subscribeToImageLoads } from "@/services/renderer/nodes/image-node";
import { transitionPreviewService } from "@/services/renderer/transition-preview";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";

export function PreviewPanel() {
	const containerRef = useRef<HTMLDivElement>(null);
	const { toggleFullscreen } = useFullscreen({ containerRef });

	return (
		<div
			ref={containerRef}
			className="panel bg-background relative flex size-full min-h-0 min-w-0 flex-col rounded-sm border"
		>
			<PreviewCanvas
				containerRef={containerRef}
				onToggleFullscreen={toggleFullscreen}
			/>
			<RenderTreeController />
		</div>
	);
}

function RenderTreeController() {
	const editor = useEditor();
	const tracksVersion = useEditor(
		(e) => e.timeline.getVersion() + e.scenes.getVersion(),
	);
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const activeProject = useEditor((e) => e.project.getActive());

	const { width, height } = usePreviewSize();

	// Owns the render tree only. Video pipeline lifecycle is bound directly
	// by `EditorCore.attachVideoCache` (media + scenes + timeline
	// subscriptions); this component MUST NOT touch videoCache.
	// biome-ignore lint/correctness/useExhaustiveDependencies: manager versions intentionally trigger rebuilding through stable editor services.
	useEffect(() => {
		if (!activeProject) return;
		const tracks =
			editor.timeline.getPreviewTracks() ??
			editor.scenes.getActiveScene().tracks;
		editor.renderer.getPreviewRenderTree();
		editor.renderer.invalidate();
		let cancelled = false;
		void preparePixelMaskAssets({
			projectId: activeProject.metadata.id,
			tracks,
		}).then(() => {
			if (!cancelled) editor.renderer.invalidate();
		});
		// Gauge A-source telemetry snapshots load asynchronously; when one
		// lands after this frame (paused preview), re-render so the gauge
		// picks up real data instead of the placeholder.
		setGaugeSnapshotInvalidator(() => {
			editor.renderer.invalidate();
		});
		return () => {
			cancelled = true;
			setGaugeSnapshotInvalidator(null);
		};
	}, [
		tracksVersion,
		mediaAssets,
		activeProject?.settings.background,
		width,
		height,
	]);

	return null;
}

function PreviewCanvas({
	containerRef,
	onToggleFullscreen,
}: {
	containerRef: React.RefObject<HTMLElement | null>;
	onToggleFullscreen: () => void;
}) {
	const canvasWrapperRef = useRef<HTMLDivElement>(null);
	const viewportRef = useRef<HTMLDivElement>(null);
	const degradedCanvasRef = useRef<HTMLCanvasElement | null>(null);
	const degradedCompositorRef = useRef(new Canvas2dPreviewCompositor());
	const lastFrameRef = useRef(-1);
	const lastSceneRef = useRef<RootNode | null>(null);
	const wasPlayingRef = useRef(false);
	const headlessSurfaceReadyRef = useRef(false);
	const headlessRenderPendingRef = useRef(false);
	const previewSeekRevisionRef = useRef(0);
	const renderPreviewRef = useRef<() => Promise<void> | undefined>(
		() => undefined,
	);
	const mainRenderGateRef = useRef(new PreviewRenderGate());
	const { width: nativeWidth, height: nativeHeight } = usePreviewSize();
	const viewportSize = useContainerSize({ containerRef: viewportRef });
	const editor = useEditor();
	const [surfaceSession, setSurfaceSession] = useState(() =>
		editor.getHeadlessSession(),
	);
	const [surfaceFallbackVersion, setSurfaceFallbackVersion] = useState(0);
	// A host compositor can retire its presentation canvas mid-session: the
	// native compositor hands every frame to its WASM fallback once the GPU
	// host rejects a submission. The surface effect below appends `getCanvas()`
	// exactly once, so follow the swap or the visible preview keeps showing the
	// retired element while frames present into a detached canvas.
	useEffect(
		() =>
			compositorHost.subscribeOutputCanvas(() =>
				setSurfaceFallbackVersion((version) => version + 1),
			),
		[],
	);
	const workerSurfaceController = editor.renderer.previewSurface;
	const workerSurfaceAvailable = surfaceSession
		? workerSurfaceController.canUse(surfaceSession)
		: false;
	const fallbackRecoveryRef = useRef<{
		session: object;
		cause: unknown;
	} | null>(null);
	const failedPreparationRef = useRef<PreviewInputRevision | null>(null);
	// Terminal failures (codec unsupported etc.) repeat every RAF frame with
	// identical messages. Log each distinct message once per session instead
	// of storming the console 60x/s.
	const reportedFailureKeysRef = useRef(new Set<string>());
	const reportFallbackPresented = useCallback(() => {
		const recovery = fallbackRecoveryRef.current;
		if (!recovery || recovery.session !== editor.getHeadlessSession()) return;
		fallbackRecoveryRef.current = null;
		console.warn("Worker preview recovered using main-thread preview", {
			mode: editor.renderer.isDegraded ? "canvas2d" : "gpu",
			cause: recovery.cause,
		});
	}, [editor]);
	const reportPreviewFailure = useCallback(
		(message: string, error: unknown, request?: PreviewInputRevision) => {
			const failure = normalizeRenderError(error);
			if (failure.code === "frame-preparation-failed" && request) {
				const previous = failedPreparationRef.current;
				failedPreparationRef.current = request;
				editor.playback.pause();
				if (
					previous &&
					matchesPreviewInputRevision(
						previous,
						request.generation,
						request.contentRevision,
					)
				)
					return;
				toast.error(failure.message);
			} else {
				if (isFatalCompositorError(error)) editor.playback.pause();
				const key = `${message}::${error instanceof Error ? `${error.name}:${error.message}` : String(error)}`;
				if (reportedFailureKeysRef.current.has(key)) return;
				reportedFailureKeysRef.current.add(key);
			}
			const recovery = fallbackRecoveryRef.current;
			if (recovery && recovery.session === editor.getHeadlessSession()) {
				console.error("Main-thread preview fallback failed", {
					cause: recovery.cause,
					error,
				});
			} else {
				console.warn(message, error);
			}
		},
		[editor],
	);
	useEffect(() => {
		const liveSession = editor.getHeadlessSession();
		if (!surfaceSession || surfaceSession !== liveSession) return;
		try {
			const subscription = surfaceSession.subscribe((event) => {
				if (
					event.type === "error" &&
					isFatalCompositorError(event.error.message)
				) {
					reportPreviewFailure("WASM compositor stopped:", event.error.message);
				}
			});
			return () => subscription.unsubscribe();
		} catch (error) {
			if (error instanceof Error && error.message === "session-disposed")
				return;
			throw error;
		}
	}, [editor, surfaceSession, reportPreviewFailure]);
	const activeProject = useEditor((e) => e.project.getActive());
	const isDegraded = useEditor((e) => e.renderer.isDegraded);
	const activeScene = useEditor((e) => e.scenes.getActiveScene());
	const { overlays } = usePreviewStore();
	const scopePanelVisible = usePreviewStore((s) => s.scopePanelVisible);
	const codecRouter = featureRegistry.getCodecBackendRouter();
	const [decodeState, setDecodeState] = useState(
		() => codecRouter.getSnapshot().decode,
	);
	const previewSessionIdRef = useRef<string | undefined>(undefined);
	const [previewSessionId, setPreviewSessionId] = useState<string>();
	const { frames: presentedSourceFrames, recordPresentedFrames } =
		usePresentedSourceFrames(overlays.temporalEmaTelemetry);
	useEffect(() => {
		const unsubscribe = codecRouter.subscribe(() =>
			setDecodeState(codecRouter.getSnapshot().decode),
		);
		setDecodeState(codecRouter.getSnapshot().decode);
		return unsubscribe;
	}, [codecRouter]);
	// Tracking runs worker-locally since the tracking cutover: no main-thread
	// frame consumer remains, so the Worker preview surface stays up whenever
	// the session allows it.
	const workerIncompatibleVisuals = hasWorkerIncompatibleVisuals(
		[activeScene.tracks.main, ...activeScene.tracks.overlay],
		{ decodeBackend: decodeState.selected },
	);
	const previewTimingVersion = useEditor((e) => {
		const fps = e.project.getActive().settings.fps;
		return [
			e.timeline.getVersion(),
			e.scenes.getVersion(),
			fps.numerator,
			fps.denominator,
		] as const;
	});
	const lastFrameTime = useMemo(() => {
		// Consume the semantic version key so this scan only reruns when timeline,
		// scene, or FPS inputs change; never from the preview rAF loop.
		void previewTimingVersion;
		return editor.timeline.getLastFrameTime();
	}, [editor, previewTimingVersion]);
	const viewport = usePreviewViewportState({
		canvasHeight: nativeHeight,
		canvasWidth: nativeWidth,
		viewportHeight: viewportSize.height,
		viewportRef,
		viewportWidth: viewportSize.width,
	});
	const [renderer, setRenderer] = useState<CanvasRenderer | null>(null);
	const rendererRef = useRef<CanvasRenderer | null>(null);
	useEffect(() => {
		mainRenderGateRef.current.invalidate();
		const currentRenderer = new CanvasRenderer({
			width: nativeWidth,
			height: nativeHeight,
			fps: activeProject.settings.fps,
		});
		rendererRef.current = currentRenderer;
		setRenderer(currentRenderer);
		return () => {
			mainRenderGateRef.current.reset();
			if (rendererRef.current === currentRenderer) rendererRef.current = null;
			currentRenderer.dispose();
		};
	}, [nativeWidth, nativeHeight, activeProject.settings.fps]);
	useEffect(() => {
		const compositor = new Canvas2dPreviewCompositor();
		degradedCompositorRef.current = compositor;
		return () => compositor.dispose();
	}, []);

	const hasRenderedRef = useRef(false);
	const previewSourcesCacheRef = useRef<{
		projectId: string;
		assets: readonly ReturnType<typeof editor.media.getAssets>[number][];
		sources: readonly ReturnType<typeof mediaAssetToRenderSourceDescriptor>[];
	} | null>(null);
	const previewScopeRevisionCacheRef = useRef<{
		projectId: string;
		settings: typeof activeProject.settings;
		sceneId: string;
		renderInputVersion: number;
		overridesKey: string;
		scopeRevision: number;
	} | null>(null);
	/**
	 * Gate the main-thread render path on the host GPU session. Frames routed
	 * to the main thread (Adaptive/plugin stitching) decode straight into that
	 * session through the plugin's texture callback; if it is not published
	 * (or was dropped after `gpu_init`), every decode fails and the frame cache
	 * never fills. The surface effect arms this whenever it attaches the
	 * main-thread canvas.
	 */
	const hostGpuSessionRef = useRef<Promise<void>>(Promise.resolve());

	useEffect(() => {
		const unsubscribeVideo = videoCache.subscribe(() => {
			editor.renderer.invalidate();
		});
		const unsubscribeImage = subscribeToImageLoads(() => {
			editor.renderer.invalidate();
		});
		// Gyro providers may prepare causal state asynchronously without changing
		// the render-tree version, so completion invalidates the preview directly.
		const onStabilizationUpdated = () => {
			editor.renderer.invalidate();
		};
		window.addEventListener(
			"rimecut-stabilization-updated",
			onStabilizationUpdated,
		);
		return () => {
			unsubscribeVideo();
			unsubscribeImage();
			window.removeEventListener(
				"rimecut-stabilization-updated",
				onStabilizationUpdated,
			);
		};
	}, [editor.renderer]);

	useEffect(() => {
		videoCache.setCanvas2dPreviewActive(isDegraded);
		return () => videoCache.setCanvas2dPreviewActive(false);
	}, [isDegraded]);

	useEffect(() => {
		let wasActive =
			editor.playback.getIsPlaying() || editor.playback.getIsScrubbing();
		const updatePlaybackGate = () => {
			const active =
				editor.playback.getIsPlaying() || editor.playback.getIsScrubbing();
			const session = editor.getHeadlessSession();
			if (session && isWorkerTrackingSession(session)) {
				if (wasActive && !active) session.expectPreview();
				session.setPlaybackState({
					active: editor.playback.getIsPlaying(),
					scrubbing: editor.playback.getIsScrubbing(),
					explicitSeek: false,
				});
			}
			wasActive = active;
		};
		const unsubscribePlayback = editor.playback.subscribe(updatePlaybackGate);
		const unsubscribeSeek = editor.playback.onSeek(() => {
			previewSeekRevisionRef.current++;
			mainRenderGateRef.current.invalidate();
			scopeService.invalidateSource();
			const session = editor.getHeadlessSession();
			if (session && isWorkerTrackingSession(session)) session.expectPreview();
			editor.renderer.invalidate();
		});
		return () => {
			unsubscribePlayback();
			unsubscribeSeek();
		};
	}, [editor]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: surfaceFallbackVersion remounts the canvas after a host/worker fallback without changing the renderer identity.
	useEffect(() => {
		const wrapper = canvasWrapperRef.current;
		const activeRenderer = rendererRef.current;
		if (!wrapper || !renderer || activeRenderer !== renderer) return;
		const liveSession = editor.getHeadlessSession();
		const session =
			surfaceSession && surfaceSession === liveSession ? surfaceSession : null;
		const workerSession =
			session &&
			isWorkerSurfaceSession(session) &&
			workerSurfaceAvailable &&
			shouldUseWorkerPreviewForScene({
				isWorkerSurfaceSession: true,
				decodeBackend: decodeState.selected,
				hasWorkerIncompatibleVisuals: workerIncompatibleVisuals,
			})
				? session
				: null;
		const mainThreadPreviewSession =
			session &&
			isWorkerTrackingSession(session) &&
			(isDegraded || !workerSession)
				? session
				: null;
		scopeService.setWorkerSource(!isDegraded ? workerSession : null);
		mainRenderGateRef.current.invalidate();
		const attachmentId = crypto.randomUUID();
		previewSessionIdRef.current = attachmentId;
		setPreviewSessionId(attachmentId);
		recordPresentedFrames([]);
		renderer.setPreviewSessionId(attachmentId);
		let surfaceEffectActive = true;
		let sphereSubscription: { unsubscribe(): void } | undefined;
		if (!isDegraded && workerSession) {
			try {
				sphereSubscription = workerSession.subscribePanoramaSphereFrames?.(
					(frame) => {
						if (
							surfaceEffectActive &&
							editor.getHeadlessSession() === workerSession
						) {
							editor.renderer.panoramaSphere.present(
								frame.request,
								frame.result,
							);
						} else {
							closePanoramaSphereBitmap(frame.result?.bitmap);
						}
					},
				);
			} catch (error) {
				if (!(error instanceof Error && error.message === "session-disposed")) {
					throw error;
				}
			}
		}
		let outputCanvas: HTMLCanvasElement;
		if (isDegraded) {
			outputCanvas =
				degradedCanvasRef.current ?? document.createElement("canvas");
			degradedCanvasRef.current = outputCanvas;
			outputCanvas.width = nativeWidth;
			outputCanvas.height = nativeHeight;
			outputCanvas.getContext("2d")?.fillRect(0, 0, nativeWidth, nativeHeight);
		} else if (workerSession) {
			outputCanvas = document.createElement("canvas");
			outputCanvas.width = nativeWidth;
			outputCanvas.height = nativeHeight;
			const offscreen = outputCanvas.transferControlToOffscreen();
			void workerSurfaceController
				.attach({
					session: workerSession,
					attach: () =>
						workerSession.attachOffscreenSurface(
							{
								previewSessionId: attachmentId,
								surfaceId: "preview",
								kind: "offscreen-canvas",
								width: nativeWidth,
								height: nativeHeight,
								version: 1,
							},
							offscreen,
						),
					isCurrent: () =>
						surfaceEffectActive &&
						editor.getHeadlessSession() === workerSession,
					onReady: () => {
						headlessSurfaceReadyRef.current = true;
						editor.renderer.invalidate();
					},
					onFallback: (cause) => {
						fallbackRecoveryRef.current = { session: workerSession, cause };
						setSurfaceFallbackVersion((version) => version + 1);
					},
				})
				.catch((error: unknown) => {
					if (
						surfaceEffectActive &&
						editor.getHeadlessSession() === workerSession
					)
						console.error("Headless preview surface attach failed", error);
				});
		} else {
			const rendererCanvas = renderer?.getOutputCanvas();
			if (!rendererCanvas) return;
			outputCanvas = rendererCanvas;
			// This branch renders and decodes on the main thread, so the host
			// GPU session must exist before the first frame is prepared. Repair
			// it here rather than after the first failed decode: the plugin's
			// texture callback answers "GPU not initialized" and the pending
			// decode stays stuck. `render` awaits this gate before preparing.
			hostGpuSessionRef.current = compositorHost
				.ensureGpuReady()
				.catch((error: unknown) => {
					console.error(
						"Host GPU session unavailable for the main-thread preview:",
						error,
					);
				});
		}
		outputCanvas.style.width = "100%";
		outputCanvas.style.height = "100%";
		outputCanvas.style.display = "block";
		outputCanvas.style.opacity = isDegraded ? "1" : "0";
		hasRenderedRef.current = isDegraded;
		wrapper.appendChild(outputCanvas);
		mainThreadPreviewSession?.setThumbnailPreviewSurfaceActive(true);
		editor.renderer.invalidate();
		return () => {
			surfaceEffectActive = false;
			sphereSubscription?.unsubscribe();
			scopeService.setWorkerSource(null);
			clearPanoramaRuntimeTelemetry(attachmentId);
			if (previewSessionIdRef.current === attachmentId) {
				previewSessionIdRef.current = undefined;
				renderer.setPreviewSessionId(undefined);
			}
			headlessSurfaceReadyRef.current = false;
			if (session) workerSurfaceController.release(session);
			mainThreadPreviewSession?.setThumbnailPreviewSurfaceActive(false);
			if (session) {
				void detachPreviewSurface(session).catch((error: unknown) =>
					console.error("Preview surface detach failed", error),
				);
			}
			outputCanvas.remove();
		};
	}, [
		editor,
		isDegraded,
		nativeHeight,
		nativeWidth,
		renderer,
		decodeState.selected,
		surfaceSession,
		workerSurfaceAvailable,
		// Re-attach the surface when the scene switches between Worker-capable and
		// main-thread-only visuals (e.g. flipping a clip to adaptive pano).
		// Without this the offscreen canvas stays bound to the Worker and the
		// main-thread render path never runs.
		workerIncompatibleVisuals,
		// Re-attach when the compositor swaps the canvas it presents into
		// (native host handing frames to its WASM fallback); the previous element
		// is retired, so keeping it mounted freezes the visible preview.
		surfaceFallbackVersion,
		recordPresentedFrames,
	]);

	const sphereCapture = useMemo(() => new PanoramaSphereCapture(), []);
	const spherePreview = editor.renderer.panoramaSphere;
	useEffect(() => () => spherePreview.reset(), [spherePreview]);
	useEffect(() => () => acceptMotionGaugeStatuses({}), []);

	const lastVersionRef = useRef(-1);

	const skipGraceRef = useRef(0);

	// ── Telemetry (Step 0) ──
	const renderTickCountRef = useRef(0);
	const renderLastSampleWallRef = useRef(performance.now());
	const renderStatsRef = useRef({ renders: 0, skipped: 0 });

	const render = useCallback(async (): Promise<void> => {
		const activeRenderer = rendererRef.current;
		if (!renderer || activeRenderer !== renderer) return;
		const renderGate = mainRenderGateRef.current;
		const renderLease = renderGate.begin(
			decodeState.selected === "native" && editor.playback.getIsPlaying()
				? 3
				: 1,
		);
		if (!renderLease) return;
		const generation = renderLease.generation;
		let releasePreparedFrame: (() => void) | undefined;
		let previewGate: {
			session: WorkerSurfaceSession;
			generation: number;
		} | null = null;
		let previewSettled = false;
		let didPresent = false;
		let deliveryHandedOff = false;
		let request: PreviewInputRevision | undefined;
		const headlessSession = editor.getHeadlessSession();
		const isCurrentRender = () =>
			rendererRef.current === renderer &&
			generation === renderGate.generation &&
			editor.getHeadlessSession() === headlessSession &&
			editor.project.getActiveOrNull() !== null &&
			(!request ||
				matchesPreviewInputRevision(
					request,
					generation,
					editor.renderer.contentRevision,
				));
		try {
			if (headlessSession !== surfaceSession) {
				setSurfaceSession(headlessSession);
				return;
			}
			const failed = failedPreparationRef.current;
			if (failed) {
				// Keep the paused frame until playback or render inputs change.
				if (
					matchesPreviewInputRevision(
						failed,
						generation,
						editor.renderer.contentRevision,
					) &&
					!editor.playback.getIsPlaying() &&
					!editor.playback.getIsScrubbing()
				)
					return;
				failedPreparationRef.current = null;
			}
			if (headlessSession && isWorkerTrackingSession(headlessSession)) {
				headlessSession.setPlaybackState({
					active: editor.playback.getIsPlaying(),
					scrubbing: editor.playback.getIsScrubbing(),
					explicitSeek: false,
				});
			}
			if (compositorHost.isLogicalQueueFull()) {
				editor.playback.holdForRender();
				return;
			}
			if (
				!shouldRenderPreviewDuringExport({
					isExporting: editor.project.getExportState().isExporting,
				})
			) {
				return;
			}
			if (decodeState.selected === null) return;
			const degraded = editor.renderer.isDegraded;
			if (
				headlessSession &&
				isWorkerSurfaceSession(headlessSession) &&
				!degraded &&
				workerSurfaceController.canUse(headlessSession) &&
				shouldUseWorkerPreviewForScene({
					isWorkerSurfaceSession: true,
					decodeBackend: decodeState.selected,
					hasWorkerIncompatibleVisuals: workerIncompatibleVisuals,
				})
			) {
				if (
					!headlessSurfaceReadyRef.current ||
					headlessRenderPendingRef.current
				)
					return;
				headlessSession.setPlaybackState({
					active: editor.playback.getIsPlaying(),
					scrubbing: editor.playback.getIsScrubbing(),
					explicitSeek: false,
				});
				headlessSession.setPanoramaPreviewOverrides(
					editor.timeline.getPanoramaPreviewOverrides(),
				);
				const currentTime = editor.playback.getCurrentTime();
				const renderTime = resolvePreviewRenderTime(currentTime, lastFrameTime);
				const activeScene = editor.scenes.getActiveScene();
				const project = editor.project.getActive();
				const renderInputVersion =
					editor.timeline.getVersion() + editor.scenes.getVersion();
				const panoramaOverrides = editor.timeline.getPanoramaPreviewOverrides();
				const overridesKey =
					panoramaOverrides.size === 0
						? ""
						: JSON.stringify([...panoramaOverrides]);
				let scopeCache = previewScopeRevisionCacheRef.current;
				if (
					!scopeCache ||
					scopeCache.projectId !== project.metadata.id ||
					scopeCache.settings !== project.settings ||
					scopeCache.sceneId !== activeScene.id ||
					scopeCache.renderInputVersion !== renderInputVersion ||
					scopeCache.overridesKey !== overridesKey
				) {
					scopeCache = {
						projectId: project.metadata.id,
						settings: project.settings,
						sceneId: activeScene.id,
						renderInputVersion,
						overridesKey,
						scopeRevision: scopeService.sourceRevision(
							JSON.stringify([
								project.metadata.id,
								project.settings,
								activeScene.id,
								renderInputVersion,
								overridesKey,
							]),
						),
					};
					previewScopeRevisionCacheRef.current = scopeCache;
				}
				const scopeRevision = scopeCache.scopeRevision;
				const renderingPreviewSessionId = previewSessionIdRef.current;
				const seekRevision = previewSeekRevisionRef.current;
				const contentRevision = editor.renderer.contentRevision;
				request = { generation, contentRevision };
				const sphereRequest = spherePreview.takeRequest(
					editor.playback.getIsPlaying() && !editor.playback.getIsScrubbing(),
				);
				headlessRenderPendingRef.current = true;
				let presentedCurrentInput = false;
				if (sphereRequest)
					spherePreview.bindOwner(headlessSession, () => {
						void headlessSession
							.releasePanoramaSphere(sphereRequest.namespace)
							.catch(() => {});
					});
				const assets = editor.media.getAssets();
				let previewSources = previewSourcesCacheRef.current;
				if (
					!previewSources ||
					previewSources.projectId !== project.metadata.id ||
					previewSources.assets !== assets
				) {
					previewSources = {
						projectId: project.metadata.id,
						assets,
						sources: assets.map((asset) =>
							mediaAssetToRenderSourceDescriptor(project.metadata.id, asset),
						),
					};
					previewSourcesCacheRef.current = previewSources;
				}
				void headlessSession
					.render({
						sessionId: headlessSession.describe().sessionId,
						surfaceId: "preview",
						sceneId: activeScene.id,
						timeMicroseconds: Math.round(
							(renderTime * 1_000_000) / TICKS_PER_SECOND,
						),
						width: nativeWidth,
						height: nativeHeight,
						sources: previewSources.sources,
						previewElementPatches: editor.timeline.getPreviewElementPatches(),
						panoramaSphere: sphereRequest ?? undefined,
						scopeRevision,
					})
					.then(async (result) => {
						const samePreview =
							generation === renderGate.generation &&
							editor.getHeadlessSession() === headlessSession;
						const currentInput =
							samePreview &&
							editor.timeline.getVersion() + editor.scenes.getVersion() ===
								renderInputVersion;
						if (currentInput && result.motionGaugeStatuses) {
							acceptMotionGaugeStatuses(result.motionGaugeStatuses);
						}
						// Match the frame already on screen. The sphere request rejects
						// stale selections, seeks, and sizes independently of edits.
						if (samePreview && sphereRequest) {
							spherePreview.present(sphereRequest, result.panoramaSphere);
						} else closePanoramaSphereBitmap(result.panoramaSphere?.bitmap);
						await completeHeadlessPreviewPresentation({
							frameIds: result.frames.map((frame) => frame.handle.frameId),
							releaseFrame: (frameId) => headlessSession.releaseFrame(frameId),
							syncPlaybackOrigin: () => editor.playback.syncPlaybackOrigin(),
						});
						if (
							previewSessionIdRef.current !== renderingPreviewSessionId ||
							editor.getHeadlessSession() !== headlessSession
						)
							return;
						recordPresentedFrames(result.sourceFrames ?? []);
						if (result.sourceFrames !== undefined) {
							editor.renderer.recordPresentedSourceFrames(result.sourceFrames);
							presentedCurrentInput =
								currentInput && result.sourceFrames.length > 0;
						}
						const canvas = canvasWrapperRef.current?.querySelector("canvas");
						if (canvas instanceof HTMLCanvasElement) canvas.style.opacity = "1";
						hasRenderedRef.current = true;
						previewSampler.tick();
					})
					.catch((error) => {
						if (!isCurrentRender()) return;
						if (
							normalizeRenderError(error).code === "frame-preparation-failed"
						) {
							reportPreviewFailure(
								"Headless preview frame preparation failed:",
								error,
								request,
							);
							return;
						}
						// Unresolvable render inputs (e.g. template placeholder assets
						// before media replacement) fail every frame; log once.
						const key = `headless-render::${error instanceof Error ? `${error.name}:${error.message}` : String(error)}`;
						if (reportedFailureKeysRef.current.has(key)) return;
						reportedFailureKeysRef.current.add(key);
						console.error("Headless preview render failed", error);
					})
					.finally(() => {
						headlessRenderPendingRef.current = false;
						// The invalidation caused by an input change can be consumed by the
						// pending-render guard. Requeue only when inputs changed while this
						// render was in flight; static failures must not create a retry storm.
						if (!editor.project.getActiveOrNull()) return;
						if (editor.renderer.contentRevision !== contentRevision) {
							editor.renderer.invalidate();
						} else if (
							renderGate.generation === generation &&
							previewSessionIdRef.current === renderingPreviewSessionId &&
							previewSeekRevisionRef.current === seekRevision &&
							editor.getHeadlessSession() === headlessSession &&
							shouldContinueWorkerPlayback({
								presented: presentedCurrentInput,
								isPlaying: editor.playback.getIsPlaying(),
								isScrubbing: editor.playback.getIsScrubbing(),
								renderedTime: renderTime,
								nextTime: resolvePreviewRenderTime(
									editor.playback.getCurrentTime(),
									lastFrameTime,
								),
							})
						) {
							// A slow frame can finish after playback has already requested the next time.
							void renderPreviewRef.current();
						}
					});
				return;
			}
			const mainThreadRenderer = rendererRef.current;
			const currentFrameRate = editor.project.getActive().settings.fps;
			if (
				!mainThreadRenderer ||
				mainThreadRenderer !== renderer ||
				mainThreadRenderer.width !== nativeWidth ||
				mainThreadRenderer.height !== nativeHeight ||
				mainThreadRenderer.fps.numerator !== currentFrameRate.numerator ||
				mainThreadRenderer.fps.denominator !== currentFrameRate.denominator
			) {
				return;
			}
			if (
				!shouldUseLegacyPreviewRenderer({
					hasSession: headlessSession !== null,
					isDegraded: degraded,
				}) &&
				!headlessSession
			) {
				console.warn("Preview render requires a bound HeadlessSession");
				return;
			}

			// One owner supplies the immutable inputs used by preview and capture.
			const renderTree = editor.renderer.getPreviewRenderTree();
			if (!renderTree) return;
			const contentRevision = editor.renderer.contentRevision;
			request = { generation, contentRevision };

			const currentTime = editor.playback.getCurrentTime();
			const renderTime = resolvePreviewRenderTime(currentTime, lastFrameTime);
			const ticksPerFrame = Math.round(
				(TICKS_PER_SECOND * renderer.fps.denominator) / renderer.fps.numerator,
			);
			const frame = Math.floor(renderTime / ticksPerFrame);
			recordPreviewQueueState(compositorHost.debugQueueSnapshot());
			recordPreviewFrameAttempt({
				timelineFrame: frame,
				stage: "main-thread",
			});

			const isPlaying = editor.playback.getIsPlaying();
			const sphereRequest = spherePreview.takeRequest(
				isPlaying && !editor.playback.getIsScrubbing(),
			);
			const playJustStarted = isPlaying && !wasPlayingRef.current;
			wasPlayingRef.current = isPlaying;

			const currentVersion = editor.renderer.renderVersion;
			const versionChanged = currentVersion !== lastVersionRef.current;

			const hasTransitionAnimations =
				transitionPreviewService.hasActiveAnimations();
			const compositor = compositorHost.installed;
			const sphereNeedsFrame =
				sphereRequest &&
				!degraded &&
				!sphereCapture.owns(compositor, sphereRequest.namespace);

			// Never skip while playing: getFrameAtSync must be called every frame to
			// keep the SyncBuffer's decoder fed. With the FrameClock master clock,
			// currentTime freezes during a decode stall — skipping here would stop
			// feeding the decoder and deadlock playback. Redundant renders while
			// playing are cheap (texture ref-cache + compositor frame fingerprint).
			const wouldSkip =
				!isPlaying &&
				frame === lastFrameRef.current &&
				renderTree === lastSceneRef.current &&
				!playJustStarted &&
				!versionChanged &&
				!hasTransitionAnimations &&
				!sphereNeedsFrame;
			if (sphereRequest)
				spherePreview.bindOwner(compositor, () => {
					void sphereCapture.release(sphereRequest.namespace);
				});
			if (wouldSkip) {
				if (skipGraceRef.current < 2) {
					skipGraceRef.current++;
				} else {
					renderStatsRef.current.skipped++;
					if (sphereRequest && !degraded) {
						spherePreview.present(
							sphereRequest,
							await sphereCapture.draw(compositor, sphereRequest),
						);
					}
					return;
				}
			} else {
				skipGraceRef.current = 0;
			}

			if (hasTransitionAnimations) {
				transitionPreviewService.tickAnimations();
			}

			// Ordering, not latency: this path decodes on the main thread and
			// uploads into the host GPU session, so the session must be live
			// before the first prepare/decode of a main-thread switch.
			const gateSession =
				headlessSession && isWorkerTrackingSession(headlessSession)
					? headlessSession
					: null;
			if (gateSession) {
				gateSession.setPlaybackState({
					active: editor.playback.getIsPlaying(),
					scrubbing: editor.playback.getIsScrubbing(),
					explicitSeek: false,
				});
				previewGate = {
					session: gateSession,
					generation: await gateSession.beginPreviewGate(),
				};
			}

			await hostGpuSessionRef.current;
			if (rendererRef.current !== renderer) return;

			const prepared = await renderer.prepareAsync({
				node: renderTree,
				time: renderTime,
				canvas2d: degraded,
				previewCaptureKey:
					isPlaying && !editor.playback.getIsScrubbing()
						? JSON.stringify([
								renderTree.params.projectId,
								contentRevision,
								previewSeekRevisionRef.current,
								nativeWidth,
								nativeHeight,
							])
						: undefined,
				panoramaSphere: !degraded ? (sphereRequest ?? undefined) : undefined,
				panoramaOutputTapRequested: scopePanelVisible,
			});
			releasePreparedFrame = prepared.release;
			if (rendererRef.current !== renderer) {
				// This prepared frame was cancelled before it reached any surface.
				presentPreparedFrame(prepared, false);
				return;
			}
			if (
				generation !== renderGate.generation ||
				editor.getHeadlessSession() !== headlessSession ||
				editor.renderer.contentRevision !== contentRevision ||
				editor.renderer.getPreviewRenderTree() !== renderTree ||
				editor.renderer.isDegraded !== degraded
			) {
				// An async prepare that lands on a stale track version is dropped
				// before any presentation, so its own feedback says so.
				presentPreparedFrame(prepared, false);
				editor.renderer.invalidate();
				return;
			}

			if (degraded) {
				if (sphereRequest) spherePreview.present(sphereRequest, null);
				const canvas = degradedCanvasRef.current;
				const context = canvas?.getContext("2d");
				if (!context) {
					previewSettled = true;
					return;
				}
				try {
					const result = degradedCompositorRef.current.render({
						frame: prepared.frame,
						textures: prepared.textures,
						context,
					});
					acceptMotionGaugeStatuses(prepared.motionGaugeStatuses ?? {});
					for (const diagnostic of result.diagnostics)
						console.warn(`[preview] ${diagnostic.message}`);
					lastSceneRef.current = renderTree;
					lastFrameRef.current = frame;
					lastVersionRef.current = currentVersion;
					recordPresentedFrames([]);
					editor.playback.syncPlaybackOrigin();
					previewSampler.tick();
					reportFallbackPresented();
					previewSettled = true;
				} catch (error) {
					if (!isCurrentRender()) return;
					lastVersionRef.current = -1;
					previewSettled = true;
					reportPreviewFailure("2D preview render failed:", error, request);
				}
				return;
			}

			try {
				const settlePresentedFrame = () => {
					didPresent = true;
					acceptMotionGaugeStatuses(prepared.motionGaugeStatuses ?? {});
					recordPresentedFrames(preparedSourceFrames(prepared));
					lastSceneRef.current = renderTree;
					editor.renderer.recordPresentedSourceFrames(
						preparedSourceFrames(prepared),
					);
					lastFrameRef.current = frame;
					lastVersionRef.current = currentVersion;
					editor.playback.syncPlaybackOrigin();
					if (!hasRenderedRef.current) {
						hasRenderedRef.current = true;
						const gpuCanvas = renderer.getOutputCanvas();
						gpuCanvas.style.opacity = "1";
					}
					previewSampler.tick();
					reportFallbackPresented();
					recordPreviewFramePresentation({
						timelineFrame: frame,
						stage: "main-thread",
						presented: true,
					});
				};
				if (sphereRequest)
					sphereCapture.reusePreparedSourceTap(
						compositorHost.installed,
						prepared.panoramaSphere,
					);
				const canOverlap =
					decodeState.selected === "native" &&
					isPlaying &&
					!sphereRequest &&
					canOverlapNativePreviewDelivery(prepared.frame, prepared.textures);
				const renderResult = renderer.renderPrepared(
					prepared,
					canOverlap
						? () => {
								deliveryHandedOff = true;
								renderGate.handoff(renderLease);
							}
						: undefined,
				);
				if (renderResult instanceof Promise) {
					await renderResult.then(
						(presented) => {
							if (
								rendererRef.current !== renderer ||
								generation !== renderGate.generation ||
								editor.getHeadlessSession() !== headlessSession
							)
								return;
							if (presented) {
								settlePresentedFrame();
								previewSettled = true;
							} else lastVersionRef.current = -1;
						},
						(error) => {
							if (!isCurrentRender()) return;
							lastVersionRef.current = -1;
							previewSettled = true;
							reportPreviewFailure("Render failed:", error, request);
						},
					);
				} else if (renderResult) {
					settlePresentedFrame();
					previewSettled = true;
				} else {
					lastVersionRef.current = -1;
				}
			} catch (err) {
				if (!isCurrentRender()) return;
				previewSettled = true;
				reportPreviewFailure("Render failed:", err, request);
			}
			if (didPresent && sphereRequest) {
				if (spherePreview.getRequest()?.namespace === sphereRequest.namespace) {
					const activeCompositor = compositorHost.installed;
					if (activeCompositor.nativeGpu === true) {
						spherePreview.present(
							sphereRequest,
							await sphereCapture.draw(
								activeCompositor,
								sphereRequest,
								prepared.panoramaSphere ?? null,
							),
						);
					} else {
						void sphereCapture
							.draw(
								activeCompositor,
								sphereRequest,
								prepared.panoramaSphere ?? null,
							)
							.then((result) => {
								spherePreview.present(sphereRequest, result);
							});
					}
				} else if (
					prepared.panoramaSphere?.sourceTap?.startsWith(
						sphereRequest.namespace,
					)
				) {
					// The preview may have submitted its shared tap during a tab close.
					await compositorHost.releaseSurfaceProgramResources(
						"",
						sphereRequest.namespace,
					);
				}
			}
			// ── Telemetry (Step 0): sample stats every 60 rAF ticks ──
			// Log gated behind localStorage.setItem('rimecut.previewTelemetry', '1')
			// so it stays out of routine dev console noise but is one flick away
			// when investigating renderFps regressions.
			renderStatsRef.current.renders++;
			renderTickCountRef.current++;
			if (renderTickCountRef.current >= 60) {
				const now = performance.now();
				const elapsedSec = (now - renderLastSampleWallRef.current) / 1000;
				const fps = renderStatsRef.current.renders / elapsedSec;
				if (
					typeof localStorage !== "undefined" &&
					localStorage.getItem("rimecut.previewTelemetry") === "1"
				) {
					console.log("[preview-telemetry]", {
						renderFps: fps.toFixed(1),
						renders: renderStatsRef.current.renders,
						skipped: renderStatsRef.current.skipped,
						elapsedSec: elapsedSec.toFixed(2),
						videoCache: videoCache.getStats(),
						playback: {
							currentTime: editor.playback.getCurrentTime(),
							isPlaying: editor.playback.getIsPlaying(),
							isScrubbing: editor.playback.getIsScrubbing(),
						},
					});
				}
				renderTickCountRef.current = 0;
				renderLastSampleWallRef.current = now;
				renderStatsRef.current = { renders: 0, skipped: 0 };
			}
		} catch (error) {
			if (!isCurrentRender()) return;
			lastVersionRef.current = -1;
			if (previewGate) previewSettled = true;
			reportPreviewFailure("Frame preparation failed:", error, request);
		} finally {
			try {
				// Every return path above (skip, backend hold, errors) must drain
				// this frame's owned nested snapshots exactly once.
				releasePreparedFrame?.();
				if (previewGate) {
					previewGate.session.setPlaybackState({
						active: editor.playback.getIsPlaying(),
						scrubbing: editor.playback.getIsScrubbing(),
						explicitSeek: false,
					});
					try {
						await previewGate.session.finishPreviewGate(
							previewGate.generation,
							previewSettled,
						);
					} catch (error) {
						previewGate.session.fail(
							error instanceof Error ? error : new Error(String(error)),
						);
					}
				}
			} finally {
				renderGate.release(renderLease);
				// Native delivery is asynchronous. Resume the existing preview
				// owner as soon as it drains instead of losing another rAF while
				// the just-presented frame's next decode is already in flight.
				if (
					didPresent &&
					!deliveryHandedOff &&
					decodeState.selected === "native" &&
					generation === renderGate.generation &&
					rendererRef.current === renderer &&
					editor.getHeadlessSession() === headlessSession &&
					editor.playback.getIsPlaying()
				)
					void renderPreviewRef.current();
			}
		}
	}, [
		renderer,
		editor,
		nativeWidth,
		nativeHeight,
		scopePanelVisible,
		decodeState.selected,
		surfaceSession,
		reportFallbackPresented,
		reportPreviewFailure,
		// Keep the render callback aligned with the surface routing decision. When
		// an adaptive panorama appears, the Worker surface must be bypassed on the
		// next frame rather than retaining a stale Worker-only callback.
		workerIncompatibleVisuals,
		lastFrameTime,
		workerSurfaceController,
		sphereCapture,
		spherePreview,
		recordPresentedFrames,
	]);

	renderPreviewRef.current = render;
	useRafLoop(render);

	useEffect(() => {
		const container = viewportRef.current;
		if (!container) return;

		let pendingZoomDelta = 0;
		let pendingPanDeltaX = 0;
		let pendingPanDeltaY = 0;
		let zoomRafId: ReturnType<typeof requestAnimationFrame> | null = null;
		let panRafId: ReturnType<typeof requestAnimationFrame> | null = null;

		const onWheel = (event: WheelEvent) => {
			const interceptor = viewport.getWheelInterceptor();
			if (interceptor?.(event)) {
				return;
			}

			const normalizedDeltaX = normalizeWheelDelta({
				delta: event.deltaX,
				deltaMode: event.deltaMode,
				pageSize: container.clientWidth,
			});
			const normalizedDeltaY = normalizeWheelDelta({
				delta: event.deltaY,
				deltaMode: event.deltaMode,
				pageSize: container.clientHeight,
			});
			const isZoomGesture = event.ctrlKey || event.metaKey;
			if (isZoomGesture) {
				event.preventDefault();
				pendingZoomDelta += normalizedDeltaY;

				if (zoomRafId === null) {
					zoomRafId = requestAnimationFrame(() => {
						const cappedDelta =
							Math.sign(pendingZoomDelta) *
							Math.min(Math.abs(pendingZoomDelta), 30);
						const zoomFactor = Math.exp(-cappedDelta / 300);

						viewport.scaleZoom({ factor: zoomFactor });
						pendingZoomDelta = 0;
						zoomRafId = null;
					});
				}

				return;
			}

			if (!viewport.canPan) {
				return;
			}

			if (normalizedDeltaX === 0 && normalizedDeltaY === 0) {
				return;
			}

			event.preventDefault();
			pendingPanDeltaX += normalizedDeltaX;
			pendingPanDeltaY += normalizedDeltaY;

			if (panRafId === null) {
				panRafId = requestAnimationFrame(() => {
					viewport.panByScreenDelta({
						deltaX: pendingPanDeltaX,
						deltaY: pendingPanDeltaY,
					});
					pendingPanDeltaX = 0;
					pendingPanDeltaY = 0;
					panRafId = null;
				});
			}
		};

		container.addEventListener("wheel", onWheel, {
			capture: true,
			passive: false,
		});

		return () => {
			container.removeEventListener("wheel", onWheel, {
				capture: true,
			});
			if (zoomRafId !== null) {
				cancelAnimationFrame(zoomRafId);
			}
			if (panRafId !== null) {
				cancelAnimationFrame(panRafId);
			}
		};
	}, [
		viewport.canPan,
		viewport.panByScreenDelta,
		viewport.scaleZoom,
		viewport.getWheelInterceptor,
	]);

	return (
		<PreviewViewportProvider value={viewport}>
			<div className="flex size-full min-h-0 min-w-0 flex-col">
				<div className="flex min-h-0 min-w-0 flex-1 p-2 pb-0">
					<div className="relative min-h-0 min-w-0 flex-1">
						<ContextMenu>
							<ContextMenuTrigger asChild>
								<div
									ref={viewportRef}
									className="relative flex size-full min-h-0 min-w-0 items-center justify-center overflow-hidden"
								>
									<div
										ref={canvasWrapperRef}
										className="absolute block overflow-hidden border"
										style={{
											left: viewport.sceneLeft,
											top: viewport.sceneTop,
											width: viewport.sceneWidth,
											height: viewport.sceneHeight,
											background:
												activeProject.settings.background.type === "blur"
													? "transparent"
													: activeProject?.settings.background.color,
										}}
									/>
									<div
										className="pointer-events-none absolute z-20 overflow-hidden"
										style={{
											left: viewport.sceneLeft,
											top: viewport.sceneTop,
											width: viewport.sceneWidth,
											height: viewport.sceneHeight,
										}}
									>
										{overlays.temporalEmaTelemetry && (
											<StaticEmaTelemetryOverlay
												previewSessionId={previewSessionId}
												frames={presentedSourceFrames}
											/>
										)}
									</div>
									<GuideOverlay />
									<PreviewInteractionOverlay />
									{overlays.bookmarks && <BookmarkNoteOverlay />}
									<PixelMaskSelectionOverlay />
								</div>
							</ContextMenuTrigger>
							<PreviewContextMenu
								onToggleFullscreen={onToggleFullscreen}
								containerRef={containerRef}
							/>
						</ContextMenu>
					</div>
				</div>
				{scopePanelVisible && <ScopePanel />}
				<PreviewToolbar onToggleFullscreen={onToggleFullscreen} />
			</div>
		</PreviewViewportProvider>
	);
}
