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
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import { Canvas2dPreviewCompositor } from "@/services/renderer/canvas2d-preview-compositor";
import { isFatalCompositorError } from "@/services/renderer/compositor/guard-bindings";
import { isWorkerTrackingSession } from "@/lib/headless/worker-adapter";
import { videoCache } from "@/services/video-cache/service";
import { featureRegistry } from "@/lib/plugins/registry";
import { PreviewInteractionOverlay } from "./preview-interaction-overlay";
import { PixelMaskSelectionOverlay } from "./pixelmask-selection-overlay";
import { preparePixelMaskAssets } from "@/lib/pixelmask/prepare";
import {
	hasWorkerIncompatibleVisuals,
	resolvePreviewSurfaceMode,
} from "./render-routing";
import {
	createPreviewSurfaceDriver,
	type PreviewSurfaceDriver,
} from "./preview-drivers";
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
import {
	type PreviewInputRevision,
	matchesPreviewInputRevision,
	shouldRenderPreviewDuringExport,
} from "./preview-render-policy";
import { PanoramaSphereCapture } from "@/services/renderer/panorama-sphere-preview";
import { PreviewRenderGate } from "@/services/renderer/preview-render-gate";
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
	const activeDriverRef = useRef<PreviewSurfaceDriver | null>(null);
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
	const [decodeState, setDecodeState] = useState(() =>
		codecRouter.getSnapshot(),
	);
	const previewSessionIdRef = useRef<string | undefined>(undefined);
	const [previewSessionId, setPreviewSessionId] = useState<string>();
	const { frames: presentedSourceFrames, recordPresentedFrames } =
		usePresentedSourceFrames(overlays.temporalEmaTelemetry);
	useEffect(() => {
		const unsubscribe = codecRouter.subscribe(() =>
			setDecodeState(codecRouter.getSnapshot()),
		);
		setDecodeState(codecRouter.getSnapshot());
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
			rendererRef.current?.cancelPreviewCaptures();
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

	const reportDeduplicatedError = useCallback(
		(key: string, message: string, error: unknown) => {
			if (reportedFailureKeysRef.current.has(key)) return;
			reportedFailureKeysRef.current.add(key);
			console.error(message, error);
		},
		[],
	);
	const sphereCapture = useMemo(() => new PanoramaSphereCapture(), []);
	const spherePreview = editor.renderer.panoramaSphere;
	useEffect(() => () => spherePreview.reset(), [spherePreview]);
	useEffect(() => () => acceptMotionGaugeStatuses({}), []);

	const previewDriverHost = useMemo(
		() => ({
			editor,
			width: nativeWidth,
			height: nativeHeight,
			renderGate: mainRenderGateRef.current,
			sphereCapture,
			getActiveRenderer: () => rendererRef.current,
			getOrCreateDegradedCanvas: () => {
				degradedCanvasRef.current ??= document.createElement("canvas");
				return degradedCanvasRef.current;
			},
			getDegradedCanvas: () => degradedCanvasRef.current,
			getDegradedCompositor: () => degradedCompositorRef.current,
			getSeekRevision: () => previewSeekRevisionRef.current,
			isCurrentPreviewSession: (id: string) =>
				previewSessionIdRef.current === id,
			onPreviewSessionAttach: (id: string) => {
				previewSessionIdRef.current = id;
				setPreviewSessionId(id);
			},
			onPreviewSessionRelease: (id: string) => {
				if (previewSessionIdRef.current === id) {
					previewSessionIdRef.current = undefined;
				}
			},
			recordPresentedFrames,
			onWorkerFallback: (session: object, cause: unknown) => {
				fallbackRecoveryRef.current = { session, cause };
				setSurfaceFallbackVersion((version) => version + 1);
			},
			reportFallbackPresented,
			reportPreviewFailure,
			reportDeduplicatedError,
			scheduleContinuation: () => {
				void renderPreviewRef.current();
			},
		}),
		[
			editor,
			nativeWidth,
			nativeHeight,
			sphereCapture,
			recordPresentedFrames,
			reportFallbackPresented,
			reportPreviewFailure,
			reportDeduplicatedError,
		],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: surfaceFallbackVersion remounts the surface driver after a host/worker fallback without changing the renderer identity.
	useEffect(() => {
		const wrapper = canvasWrapperRef.current;
		const activeRenderer = rendererRef.current;
		if (!wrapper || !renderer || activeRenderer !== renderer) return;
		const liveSession = editor.getHeadlessSession();
		const session =
			surfaceSession && surfaceSession === liveSession ? surfaceSession : null;
		const surfaceMode = resolvePreviewSurfaceMode({
			isDegraded,
			isWorkerSurfaceSession: Boolean(
				session && isWorkerSurfaceSession(session),
			),
			workerSurfaceAvailable,
			decodeBackend: decodeState.selected,
			hasWorkerIncompatibleVisuals: workerIncompatibleVisuals,
		});
		const driver = createPreviewSurfaceDriver({
			mode: surfaceMode,
			session,
			renderer,
			host: previewDriverHost,
		});
		if (!driver.mount(wrapper)) return;
		activeDriverRef.current = driver;
		return () => {
			if (activeDriverRef.current === driver) {
				activeDriverRef.current = null;
			}
			driver.dispose();
		};
	}, [
		editor,
		isDegraded,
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
		previewDriverHost,
	]);

	const render = useCallback(async (): Promise<void> => {
		const activeRenderer = rendererRef.current;
		if (!renderer || activeRenderer !== renderer) return;
		const headlessSession = editor.getHeadlessSession();
		if (headlessSession !== surfaceSession) {
			setSurfaceSession(headlessSession);
			return;
		}
		const renderGate = mainRenderGateRef.current;
		const failed = failedPreparationRef.current;
		if (failed) {
			// Keep the paused frame until playback or render inputs change.
			if (
				matchesPreviewInputRevision(
					failed,
					renderGate.generation,
					editor.renderer.contentRevision,
				) &&
				!editor.playback.getIsPlaying() &&
				!editor.playback.getIsScrubbing()
			) {
				return;
			}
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
		const activeDriver = activeDriverRef.current;
		if (!activeDriver) return;
		await activeDriver.renderFrame({
			lastFrameTime,
			scopePanelVisible,
			decodeBackend: decodeState.selected,
		});
	}, [
		renderer,
		editor,
		scopePanelVisible,
		decodeState.selected,
		surfaceSession,
		lastFrameTime,
	]);

	const renderRafTick = useCallback(
		({ frameTime }: { time: number; frameTime: number }) => {
			editor.playback.syncClockForRafFrame?.(frameTime);
			void render();
		},
		[editor, render],
	);

	renderPreviewRef.current = render;
	useRafLoop(renderRafTick);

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
