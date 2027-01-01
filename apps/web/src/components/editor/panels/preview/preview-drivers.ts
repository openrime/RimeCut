import type { CodecBackendPreference } from "@rimecut/api";
import { normalizeRenderError } from "@rimecut/api";
import type { HeadlessSession } from "@rimecut/api/headless";
import { clearPanoramaRuntimeTelemetry } from "@rimecut/panorama-contract";
import type { EditorCore } from "@/core";
import { mediaAssetToRenderSourceDescriptor } from "@/lib/headless/media-source-adapter";
import {
	isWorkerTrackingSession,
	type WorkerSurfaceSession,
} from "@/lib/headless/worker-adapter";
import { isWorkerSurfaceSession } from "@/lib/headless/worker-surface-session";
import { previewSampler } from "@/lib/status-bar/raf-sampler";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import {
	type CanvasRenderer,
	presentPreparedFrame,
} from "@/services/renderer/canvas-renderer";
import type { Canvas2dPreviewCompositor } from "@/services/renderer/canvas2d-preview-compositor";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { completeHeadlessPreviewPresentation } from "@/services/renderer/headless-preview-presentation";
import { acceptMotionGaugeStatuses } from "@/services/renderer/motion-gauge";
import type { RootNode } from "@/services/renderer/nodes/root-node";
import {
	closePanoramaSphereBitmap,
	type PanoramaSphereCapture,
} from "@/services/renderer/panorama-sphere-preview";
import {
	canOverlapNativePreviewDelivery,
	type PreviewRenderGate,
} from "@/services/renderer/preview-render-gate";
import { detachPreviewSurface } from "@/services/renderer/preview-surface-lifecycle";
import {
	type PresentedSourceFrame,
	preparedSourceFrames,
} from "@/services/renderer/source-frame-observation";
import { transitionPreviewService } from "@/services/renderer/transition-preview";
import { scopeService } from "@/services/scopes/scope-service";
import {
	recordPreviewFrameAttempt,
	recordPreviewFramePresentation,
	recordPreviewQueueState,
} from "@/services/video-cache/preview-diagnostics";
import { videoCache } from "@/services/video-cache/service";
import {
	matchesPreviewInputRevision,
	type PreviewInputRevision,
	type PreviewScopeSignatureCache,
	resolvePreviewRenderTime,
	resolvePreviewScopeRevision,
	shouldContinuePreviewPlayback,
} from "./preview-render-policy";
import {
	type PreviewSurfaceMode,
	shouldUseLegacyPreviewRenderer,
} from "./render-routing";

export interface PreviewFrameTickInput {
	readonly lastFrameTime: number;
	readonly scopePanelVisible: boolean;
	readonly decodeBackend: CodecBackendPreference | null;
}

export interface PreviewSurfaceDriver {
	readonly mode: PreviewSurfaceMode;
	readonly previewSessionId: string;
	mount(wrapper: HTMLElement): boolean;
	renderFrame(input: PreviewFrameTickInput): Promise<void>;
	dispose(): void;
}

export interface PreviewDriverHost {
	readonly editor: EditorCore;
	readonly width: number;
	readonly height: number;
	readonly renderGate: PreviewRenderGate;
	readonly sphereCapture: PanoramaSphereCapture;
	readonly getActiveRenderer: () => CanvasRenderer | null;
	readonly getOrCreateDegradedCanvas: () => HTMLCanvasElement;
	readonly getDegradedCanvas: () => HTMLCanvasElement | null;
	readonly getDegradedCompositor: () => Canvas2dPreviewCompositor;
	readonly getSeekRevision: () => number;
	readonly isCurrentPreviewSession: (previewSessionId: string) => boolean;
	readonly onPreviewSessionAttach: (previewSessionId: string) => void;
	readonly onPreviewSessionRelease: (previewSessionId: string) => void;
	readonly recordPresentedFrames: (
		frames: readonly PresentedSourceFrame[],
	) => void;
	readonly onWorkerFallback: (
		session: WorkerSurfaceSession,
		cause: unknown,
	) => void;
	readonly reportFallbackPresented: () => void;
	readonly reportPreviewFailure: (
		message: string,
		error: unknown,
		request?: PreviewInputRevision,
	) => void;
	readonly reportDeduplicatedError: (
		key: string,
		message: string,
		error: unknown,
	) => void;
	readonly scheduleContinuation: () => void;
}

export interface PreviewDriverDependencies {
	readonly compositor?: Pick<
		typeof compositorHost,
		| "installed"
		| "ensureGpuReady"
		| "debugQueueSnapshot"
		| "releaseSurfaceProgramResources"
	>;
	readonly scopes?: Pick<
		typeof scopeService,
		"setWorkerSource" | "sourceRevision"
	>;
	readonly transitions?: Pick<
		typeof transitionPreviewService,
		"hasActiveAnimations" | "tickAnimations"
	>;
	readonly sampler?: Pick<typeof previewSampler, "tick">;
	readonly createPreviewSessionId?: () => string;
}

function defaultDependencies(
	overrides?: PreviewDriverDependencies,
): Required<PreviewDriverDependencies> {
	return {
		compositor: overrides?.compositor ?? compositorHost,
		scopes: overrides?.scopes ?? scopeService,
		transitions: overrides?.transitions ?? transitionPreviewService,
		sampler: overrides?.sampler ?? previewSampler,
		createPreviewSessionId:
			overrides?.createPreviewSessionId ?? (() => crypto.randomUUID()),
	};
}

function styleSurfaceCanvas(
	canvas: HTMLCanvasElement,
	initiallyVisible: boolean,
): void {
	canvas.style.width = "100%";
	canvas.style.height = "100%";
	canvas.style.display = "block";
	canvas.style.opacity = initiallyVisible ? "1" : "0";
}

/**
 * Worker OffscreenCanvas preview driver used by standard WebCodecs scenes.
 * Owns offscreen surface attachment, sphere event subscription, scope revision
 * caching, and asynchronous headless render continuation.
 */
export class WorkerPreviewDriver implements PreviewSurfaceDriver {
	readonly mode: PreviewSurfaceMode = "worker";
	readonly previewSessionId: string;
	private readonly deps: Required<PreviewDriverDependencies>;
	private active = false;
	private surfaceReady = false;
	private renderPending = false;
	private outputCanvas: HTMLCanvasElement | null = null;
	private sphereSubscription: { unsubscribe(): void } | undefined;
	private previewSourcesCache: {
		projectId: string;
		assets: readonly ReturnType<EditorCore["media"]["getAssets"]>[number][];
		sources: readonly ReturnType<typeof mediaAssetToRenderSourceDescriptor>[];
	} | null = null;
	private scopeSignatureCache: PreviewScopeSignatureCache<
		ReturnType<EditorCore["project"]["getActive"]>["settings"]
	> | null = null;

	constructor(
		private readonly session: WorkerSurfaceSession,
		private readonly renderer: CanvasRenderer,
		private readonly host: PreviewDriverHost,
		deps?: PreviewDriverDependencies,
	) {
		this.deps = defaultDependencies(deps);
		this.previewSessionId = this.deps.createPreviewSessionId();
	}

	mount(wrapper: HTMLElement): boolean {
		const { editor, width, height, renderGate } = this.host;
		this.deps.scopes.setWorkerSource(this.session);
		renderGate.invalidate();
		this.host.onPreviewSessionAttach(this.previewSessionId);
		this.host.recordPresentedFrames([]);
		this.renderer.setPreviewSessionId(this.previewSessionId);
		this.active = true;
		try {
			this.sphereSubscription = this.session.subscribePanoramaSphereFrames?.(
				(frame) => {
					if (this.active && editor.getHeadlessSession() === this.session) {
						editor.renderer.panoramaSphere.present(frame.request, frame.result);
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

		const outputCanvas = document.createElement("canvas");
		outputCanvas.width = width;
		outputCanvas.height = height;
		const offscreen = outputCanvas.transferControlToOffscreen();
		void editor.renderer.previewSurface
			.attach({
				session: this.session,
				attach: () =>
					this.session.attachOffscreenSurface(
						{
							previewSessionId: this.previewSessionId,
							surfaceId: "preview",
							kind: "offscreen-canvas",
							width,
							height,
							version: 1,
						},
						offscreen,
					),
				isCurrent: () =>
					this.active && editor.getHeadlessSession() === this.session,
				onReady: () => {
					this.surfaceReady = true;
					editor.renderer.invalidate();
				},
				onFallback: (cause) => {
					this.host.onWorkerFallback(this.session, cause);
				},
			})
			.catch((error: unknown) => {
				if (this.active && editor.getHeadlessSession() === this.session) {
					console.error("Headless preview surface attach failed", error);
				}
			});

		styleSurfaceCanvas(outputCanvas, false);
		this.outputCanvas = outputCanvas;
		wrapper.appendChild(outputCanvas);
		editor.renderer.invalidate();
		return true;
	}

	async renderFrame({ lastFrameTime }: PreviewFrameTickInput): Promise<void> {
		if (!this.active || !this.surfaceReady || this.renderPending) return;
		const { editor, width, height, renderGate } = this.host;
		if (
			editor.renderer.isDegraded ||
			editor.getHeadlessSession() !== this.session ||
			!editor.renderer.previewSurface.canUse(this.session)
		) {
			return;
		}
		const renderLease = renderGate.begin(1);
		if (!renderLease) return;
		const generation = renderLease.generation;
		try {
			this.session.setPlaybackState({
				active: editor.playback.getIsPlaying(),
				scrubbing: editor.playback.getIsScrubbing(),
				explicitSeek: false,
			});
			const panoramaOverrides =
				editor.timeline.getWorkerPanoramaPreviewOverrides();
			this.session.setPanoramaPreviewOverrides(panoramaOverrides);
			const currentTime = editor.playback.getCurrentTime();
			const renderTime = resolvePreviewRenderTime(currentTime, lastFrameTime);
			const activeScene = editor.scenes.getActiveScene();
			const project = editor.project.getActive();
			const renderInputVersion =
				editor.timeline.getVersion() + editor.scenes.getVersion();
			const { nextCache: nextScopeCache, scopeRevision } =
				resolvePreviewScopeRevision({
					cache: this.scopeSignatureCache,
					projectId: project.metadata.id,
					settings: project.settings,
					sceneId: activeScene.id,
					renderInputVersion,
					panoramaOverrides,
					sourceRevision: (signature) =>
						this.deps.scopes.sourceRevision(signature),
				});
			this.scopeSignatureCache = nextScopeCache;
			const renderingPreviewSessionId = this.previewSessionId;
			const seekRevision = this.host.getSeekRevision();
			const contentRevision = editor.renderer.contentRevision;
			const request: PreviewInputRevision = { generation, contentRevision };
			const spherePreview = editor.renderer.panoramaSphere;
			const sphereRequest = spherePreview.takeRequest(
				editor.playback.getIsPlaying() && !editor.playback.getIsScrubbing(),
			);
			this.renderPending = true;
			let presentedCurrentInput = false;
			if (sphereRequest) {
				spherePreview.bindOwner(this.session, () => {
					void this.session
						.releasePanoramaSphere(sphereRequest.namespace)
						.catch(() => {});
				});
			}
			const assets = editor.media.getAssets();
			let previewSources = this.previewSourcesCache;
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
				this.previewSourcesCache = previewSources;
			}
			const isCurrentRender = () =>
				this.host.getActiveRenderer() === this.renderer &&
				generation === renderGate.generation &&
				editor.getHeadlessSession() === this.session &&
				editor.project.getActiveOrNull() !== null &&
				matchesPreviewInputRevision(
					request,
					generation,
					editor.renderer.contentRevision,
				);
			void this.session
				.render({
					sessionId: this.session.describe().sessionId,
					surfaceId: "preview",
					sceneId: activeScene.id,
					timeMicroseconds: Math.round(
						(renderTime * 1_000_000) / TICKS_PER_SECOND,
					),
					width,
					height,
					sources: previewSources.sources,
					previewElementPatches: editor.timeline.getPreviewElementPatches(),
					panoramaSphere: sphereRequest ?? undefined,
					scopeRevision,
				})
				.then(async (result) => {
					const samePreview =
						generation === renderGate.generation &&
						editor.getHeadlessSession() === this.session;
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
					} else {
						closePanoramaSphereBitmap(result.panoramaSphere?.bitmap);
					}
					await completeHeadlessPreviewPresentation({
						frameIds: result.frames.map((frame) => frame.handle.frameId),
						releaseFrame: (frameId) => this.session.releaseFrame(frameId),
						syncPlaybackOrigin: () => editor.playback.syncPlaybackOrigin(),
					});
					if (
						!this.host.isCurrentPreviewSession(renderingPreviewSessionId) ||
						editor.getHeadlessSession() !== this.session
					) {
						return;
					}
					this.host.recordPresentedFrames(result.sourceFrames ?? []);
					if (result.sourceFrames !== undefined) {
						editor.renderer.recordPresentedSourceFrames(result.sourceFrames);
						presentedCurrentInput =
							currentInput && result.sourceFrames.length > 0;
					}
					if (this.outputCanvas) {
						this.outputCanvas.style.opacity = "1";
					}
					this.deps.sampler.tick();
				})
				.catch((error) => {
					if (!isCurrentRender()) return;
					if (normalizeRenderError(error).code === "frame-preparation-failed") {
						this.host.reportPreviewFailure(
							"Headless preview frame preparation failed:",
							error,
							request,
						);
						return;
					}
					const key = `headless-render::${error instanceof Error ? `${error.name}:${error.message}` : String(error)}`;
					this.host.reportDeduplicatedError(
						key,
						"Headless preview render failed",
						error,
					);
				})
				.finally(() => {
					this.renderPending = false;
					// The invalidation caused by an input change can be consumed by the
					// pending-render guard. Requeue only when inputs changed while this
					// render was in flight; static failures must not create a retry storm.
					if (!editor.project.getActiveOrNull()) return;
					if (editor.renderer.contentRevision !== contentRevision) {
						editor.renderer.invalidate();
					} else if (
						renderGate.generation === generation &&
						this.host.isCurrentPreviewSession(renderingPreviewSessionId) &&
						this.host.getSeekRevision() === seekRevision &&
						editor.getHeadlessSession() === this.session &&
						shouldContinuePreviewPlayback({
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
						this.host.scheduleContinuation();
					}
				});
		} finally {
			renderGate.release(renderLease);
		}
	}

	dispose(): void {
		this.active = false;
		this.surfaceReady = false;
		this.sphereSubscription?.unsubscribe();
		this.sphereSubscription = undefined;
		this.deps.scopes.setWorkerSource(null);
		clearPanoramaRuntimeTelemetry(this.previewSessionId);
		if (this.host.isCurrentPreviewSession(this.previewSessionId)) {
			this.host.onPreviewSessionRelease(this.previewSessionId);
			this.renderer.setPreviewSessionId(undefined);
		}
		this.host.editor.renderer.previewSurface.release(this.session);
		void detachPreviewSurface(this.session).catch((error: unknown) =>
			console.error("Preview surface detach failed", error),
		);
		this.outputCanvas?.remove();
		this.outputCanvas = null;
	}
}

/**
 * Main-thread preview driver serving Native GPU presentation, Worker-incompatible
 * Web scenes (e.g. Adaptive panorama / Premium gyro), and Canvas2D degraded mode.
 */
export class MainThreadPreviewDriver implements PreviewSurfaceDriver {
	readonly previewSessionId: string;
	private readonly deps: Required<PreviewDriverDependencies>;
	private active = false;
	private hasRendered = false;
	private outputCanvas: HTMLCanvasElement | null = null;
	private hostGpuSession: Promise<void> = Promise.resolve();
	private lastFrame = -1;
	private lastScene: RootNode | null = null;
	private wasPlaying = false;
	private playbackGateSettled = false;
	private playbackGateSeekRevision = -1;
	private lastVersion = -1;
	private skipGrace = 0;
	private renderTickCount = 0;
	private renderLastSampleWall = performance.now();
	private renderStats = { renders: 0, skipped: 0 };

	constructor(
		readonly mode: "degraded" | "main-gpu",
		private readonly session: HeadlessSession | null,
		private readonly renderer: CanvasRenderer,
		private readonly host: PreviewDriverHost,
		deps?: PreviewDriverDependencies,
	) {
		this.deps = defaultDependencies(deps);
		this.previewSessionId = this.deps.createPreviewSessionId();
	}

	private trackingSession(): WorkerSurfaceSession | null {
		return this.session && isWorkerTrackingSession(this.session)
			? this.session
			: null;
	}

	mount(wrapper: HTMLElement): boolean {
		const { editor, width, height, renderGate } = this.host;
		const degraded = this.mode === "degraded";
		let outputCanvas: HTMLCanvasElement;
		if (degraded) {
			outputCanvas = this.host.getOrCreateDegradedCanvas();
			outputCanvas.width = width;
			outputCanvas.height = height;
			outputCanvas.getContext("2d")?.fillRect(0, 0, width, height);
		} else {
			const rendererCanvas = this.renderer.getOutputCanvas();
			if (!rendererCanvas) return false;
			outputCanvas = rendererCanvas;
			// This branch renders and decodes on the main thread, so the host
			// GPU session must exist before the first frame is prepared. Repair
			// it here rather than after the first failed decode: the plugin's
			// texture callback answers "GPU not initialized" and the pending
			// decode stays stuck. `renderFrame` awaits this gate before preparing.
			this.hostGpuSession = this.deps.compositor
				.ensureGpuReady()
				.catch((error: unknown) => {
					console.error(
						"Host GPU session unavailable for the main-thread preview:",
						error,
					);
				});
		}

		this.deps.scopes.setWorkerSource(null);
		renderGate.invalidate();
		this.host.onPreviewSessionAttach(this.previewSessionId);
		this.host.recordPresentedFrames([]);
		this.renderer.setPreviewSessionId(this.previewSessionId);
		this.active = true;
		this.playbackGateSettled = false;
		this.playbackGateSeekRevision = -1;
		this.hasRendered = degraded;
		styleSurfaceCanvas(outputCanvas, degraded);
		this.outputCanvas = outputCanvas;
		wrapper.appendChild(outputCanvas);
		this.trackingSession()?.setThumbnailPreviewSurfaceActive(true);
		editor.renderer.invalidate();
		return true;
	}

	async renderFrame({
		lastFrameTime,
		scopePanelVisible,
		decodeBackend,
	}: PreviewFrameTickInput): Promise<void> {
		if (!this.active) return;
		const { editor, width, height, renderGate, sphereCapture } = this.host;
		const degraded = this.mode === "degraded";
		if (editor.renderer.isDegraded !== degraded) return;
		const renderLease = renderGate.begin(
			decodeBackend === "native" && editor.playback.getIsPlaying() ? 3 : 1,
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
		let renderedTime: number | undefined;
		let renderSeekRevision: number | undefined;
		let request: PreviewInputRevision | undefined;
		const headlessSession = editor.getHeadlessSession();
		const isCurrentRender = () =>
			this.host.getActiveRenderer() === this.renderer &&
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
			const mainThreadRenderer = this.host.getActiveRenderer();
			const currentFrameRate = editor.project.getActive().settings.fps;
			if (
				!mainThreadRenderer ||
				mainThreadRenderer !== this.renderer ||
				mainThreadRenderer.width !== width ||
				mainThreadRenderer.height !== height ||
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
			renderedTime = renderTime;
			renderSeekRevision = this.host.getSeekRevision();
			const ticksPerFrame = Math.round(
				(TICKS_PER_SECOND * this.renderer.fps.denominator) /
					this.renderer.fps.numerator,
			);
			const frame = Math.floor(renderTime / ticksPerFrame);
			recordPreviewQueueState(this.deps.compositor.debugQueueSnapshot());
			recordPreviewFrameAttempt({
				timelineFrame: frame,
				stage: "main-thread",
			});

			const isPlaying = editor.playback.getIsPlaying();
			const isScrubbing = editor.playback.getIsScrubbing();
			const spherePreview = editor.renderer.panoramaSphere;
			const sphereRequest = spherePreview.takeRequest(
				isPlaying && !isScrubbing,
			);
			const playJustStarted = isPlaying && !this.wasPlaying;
			this.wasPlaying = isPlaying;
			if (
				decodeBackend !== "native" ||
				!isPlaying ||
				isScrubbing ||
				playJustStarted ||
				renderSeekRevision !== this.playbackGateSeekRevision
			) {
				this.playbackGateSettled = false;
			}

			const currentVersion = editor.renderer.renderVersion;
			const versionChanged = currentVersion !== this.lastVersion;

			const hasTransitionAnimations =
				this.deps.transitions.hasActiveAnimations();
			const compositor = this.deps.compositor.installed;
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
				frame === this.lastFrame &&
				renderTree === this.lastScene &&
				!playJustStarted &&
				!versionChanged &&
				!hasTransitionAnimations &&
				!sphereNeedsFrame;
			if (sphereRequest) {
				spherePreview.bindOwner(compositor, () => {
					void sphereCapture.release(sphereRequest.namespace);
				});
			}
			if (wouldSkip) {
				if (this.skipGrace < 2) {
					this.skipGrace++;
				} else {
					this.renderStats.skipped++;
					if (sphereRequest && !degraded) {
						spherePreview.present(
							sphereRequest,
							await sphereCapture.draw(compositor, sphereRequest),
						);
					}
					return;
				}
			} else {
				this.skipGrace = 0;
			}

			if (hasTransitionAnimations) {
				this.deps.transitions.tickAnimations();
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
					active: isPlaying,
					scrubbing: isScrubbing,
					explicitSeek: false,
				});
				if (!this.playbackGateSettled) {
					previewGate = {
						session: gateSession,
						generation: await gateSession.beginPreviewGate(),
					};
				}
			}

			await this.hostGpuSession;
			if (this.host.getActiveRenderer() !== this.renderer) return;

			const prepared = await this.renderer.prepareAsync({
				node: renderTree,
				time: renderTime,
				canvas2d: degraded,
				previewCaptureKey:
					isPlaying && !editor.playback.getIsScrubbing()
						? JSON.stringify([
								renderTree.params.projectId,
								contentRevision,
								this.host.getSeekRevision(),
								width,
								height,
							])
						: undefined,
				panoramaSphere: !degraded ? (sphereRequest ?? undefined) : undefined,
				panoramaOutputTapRequested: scopePanelVisible,
			});
			releasePreparedFrame = prepared.release;
			if (this.host.getActiveRenderer() !== this.renderer) {
				// This prepared frame was cancelled before it reached any surface.
				presentPreparedFrame(prepared, false);
				return;
			}
			if (
				generation !== renderGate.generation ||
				editor.getHeadlessSession() !== headlessSession ||
				!editor.renderer.canPresentPreviewRenderTree(renderTree) ||
				editor.renderer.isDegraded !== degraded
			) {
				// Retire changed scene inputs, while allowing an already prepared
				// panorama sample to present as the camera handoff keeps advancing.
				presentPreparedFrame(prepared, false);
				editor.renderer.invalidate();
				return;
			}

			if (degraded) {
				if (sphereRequest) spherePreview.present(sphereRequest, null);
				const canvas = this.host.getDegradedCanvas();
				const context = canvas?.getContext("2d");
				if (!context) {
					previewSettled = true;
					return;
				}
				try {
					const result = this.host.getDegradedCompositor().render({
						frame: prepared.frame,
						textures: prepared.textures,
						context,
					});
					acceptMotionGaugeStatuses(prepared.motionGaugeStatuses ?? {});
					for (const diagnostic of result.diagnostics) {
						console.warn(`[preview] ${diagnostic.message}`);
					}
					this.lastScene = renderTree;
					this.lastFrame = frame;
					this.lastVersion = currentVersion;
					this.host.recordPresentedFrames([]);
					editor.playback.syncPlaybackOrigin();
					this.deps.sampler.tick();
					this.host.reportFallbackPresented();
					previewSettled = true;
				} catch (error) {
					if (!isCurrentRender()) return;
					this.lastVersion = -1;
					previewSettled = true;
					this.host.reportPreviewFailure(
						"2D preview render failed:",
						error,
						request,
					);
				}
				return;
			}

			try {
				const settlePresentedFrame = () => {
					didPresent = true;
					acceptMotionGaugeStatuses(prepared.motionGaugeStatuses ?? {});
					const sourceFrames = preparedSourceFrames(prepared);
					this.host.recordPresentedFrames(sourceFrames);
					this.lastScene = renderTree;
					editor.renderer.recordPresentedSourceFrames(sourceFrames);
					this.lastFrame = frame;
					this.lastVersion = currentVersion;
					editor.playback.syncPlaybackOrigin();
					if (!this.hasRendered) {
						this.hasRendered = true;
						const gpuCanvas = this.renderer.getOutputCanvas();
						gpuCanvas.style.opacity = "1";
					}
					this.deps.sampler.tick();
					this.host.reportFallbackPresented();
					recordPreviewFramePresentation({
						timelineFrame: frame,
						stage: "main-thread",
						presented: true,
					});
				};
				if (sphereRequest) {
					sphereCapture.reusePreparedSourceTap(
						this.deps.compositor.installed,
						prepared.panoramaSphere,
					);
				}
				const canOverlap =
					decodeBackend === "native" &&
					isPlaying &&
					!sphereRequest &&
					canOverlapNativePreviewDelivery(prepared.frame, prepared.textures);
				const renderResult = this.renderer.renderPrepared(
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
								this.host.getActiveRenderer() !== this.renderer ||
								generation !== renderGate.generation ||
								editor.getHeadlessSession() !== headlessSession
							) {
								return;
							}
							if (presented) {
								settlePresentedFrame();
								previewSettled = true;
							} else {
								this.lastVersion = -1;
							}
						},
						(error) => {
							if (!isCurrentRender()) return;
							this.lastVersion = -1;
							previewSettled = true;
							this.host.reportPreviewFailure("Render failed:", error, request);
						},
					);
				} else if (renderResult) {
					settlePresentedFrame();
					previewSettled = true;
				} else {
					this.lastVersion = -1;
				}
			} catch (err) {
				if (!isCurrentRender()) return;
				previewSettled = true;
				this.host.reportPreviewFailure("Render failed:", err, request);
			}

			if (didPresent && sphereRequest) {
				if (spherePreview.getRequest()?.namespace === sphereRequest.namespace) {
					const activeCompositor = this.deps.compositor.installed;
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
					await this.deps.compositor.releaseSurfaceProgramResources(
						"",
						sphereRequest.namespace,
					);
				}
			}

			this.recordTelemetryTick();
		} catch (error) {
			if (!isCurrentRender()) return;
			this.lastVersion = -1;
			if (previewGate) previewSettled = true;
			this.host.reportPreviewFailure(
				"Frame preparation failed:",
				error,
				request,
			);
		} finally {
			try {
				// Every return path above (skip, backend hold, errors) must drain
				// this frame's owned nested snapshots exactly once.
				releasePreparedFrame?.();
				if (previewGate) {
					const stillPlaying = editor.playback.getIsPlaying();
					const stillScrubbing = editor.playback.getIsScrubbing();
					previewGate.session.setPlaybackState({
						active: stillPlaying,
						scrubbing: stillScrubbing,
						explicitSeek: false,
					});
					try {
						await previewGate.session.finishPreviewGate(
							previewGate.generation,
							previewSettled,
						);
						if (
							decodeBackend === "native" &&
							previewSettled &&
							stillPlaying &&
							!stillScrubbing &&
							renderSeekRevision !== undefined &&
							this.host.getSeekRevision() === renderSeekRevision
						) {
							this.playbackGateSettled = true;
							this.playbackGateSeekRevision = renderSeekRevision;
						}
					} catch (error) {
						this.playbackGateSettled = false;
						previewGate.session.fail(
							error instanceof Error ? error : new Error(String(error)),
						);
					}
				}
			} finally {
				renderGate.release(renderLease);
				// Native delivery is asynchronous. Resume the existing preview
				// owner as soon as it drains when playback time has already
				// advanced past the rendered frame (matching Worker playback),
				// instead of losing another rAF or re-entering at the same time.
				if (
					generation === renderGate.generation &&
					this.host.getSeekRevision() === renderSeekRevision &&
					this.host.getActiveRenderer() === this.renderer &&
					editor.getHeadlessSession() === headlessSession &&
					shouldContinuePreviewPlayback({
						enabled: decodeBackend === "native",
						deliveryHandedOff,
						presented: didPresent,
						isPlaying: editor.playback.getIsPlaying(),
						isScrubbing: editor.playback.getIsScrubbing(),
						renderedTime,
						nextTime: resolvePreviewRenderTime(
							editor.playback.getCurrentTime(),
							lastFrameTime,
						),
					})
				) {
					this.host.scheduleContinuation();
				}
			}
		}
	}

	private recordTelemetryTick(): void {
		const { editor } = this.host;
		this.renderStats.renders++;
		this.renderTickCount++;
		if (this.renderTickCount < 60) return;
		const now = performance.now();
		const elapsedSec = (now - this.renderLastSampleWall) / 1000;
		const fps = this.renderStats.renders / elapsedSec;
		if (
			typeof localStorage !== "undefined" &&
			localStorage.getItem("rimecut.previewTelemetry") === "1"
		) {
			console.log("[preview-telemetry]", {
				renderFps: fps.toFixed(1),
				renders: this.renderStats.renders,
				skipped: this.renderStats.skipped,
				elapsedSec: elapsedSec.toFixed(2),
				videoCache: videoCache.getStats(),
				playback: {
					currentTime: editor.playback.getCurrentTime(),
					isPlaying: editor.playback.getIsPlaying(),
					isScrubbing: editor.playback.getIsScrubbing(),
				},
			});
		}
		this.renderTickCount = 0;
		this.renderLastSampleWall = now;
		this.renderStats = { renders: 0, skipped: 0 };
	}

	dispose(): void {
		this.active = false;
		this.playbackGateSettled = false;
		this.playbackGateSeekRevision = -1;
		this.deps.scopes.setWorkerSource(null);
		clearPanoramaRuntimeTelemetry(this.previewSessionId);
		if (this.host.isCurrentPreviewSession(this.previewSessionId)) {
			this.host.onPreviewSessionRelease(this.previewSessionId);
			this.renderer.setPreviewSessionId(undefined);
		}
		if (this.session) {
			this.host.editor.renderer.previewSurface.release(this.session);
		}
		this.trackingSession()?.setThumbnailPreviewSurfaceActive(false);
		if (this.session) {
			void detachPreviewSurface(this.session).catch((error: unknown) =>
				console.error("Preview surface detach failed", error),
			);
		}
		this.outputCanvas?.remove();
		this.outputCanvas = null;
	}
}

export function createPreviewSurfaceDriver({
	mode,
	session,
	renderer,
	host,
	deps,
}: {
	readonly mode: PreviewSurfaceMode;
	readonly session: HeadlessSession | null;
	readonly renderer: CanvasRenderer;
	readonly host: PreviewDriverHost;
	readonly deps?: PreviewDriverDependencies;
}): PreviewSurfaceDriver {
	if (mode === "worker" && session && isWorkerSurfaceSession(session)) {
		return new WorkerPreviewDriver(session, renderer, host, deps);
	}
	return new MainThreadPreviewDriver(
		mode === "degraded" ? "degraded" : "main-gpu",
		session,
		renderer,
		host,
		deps,
	);
}
