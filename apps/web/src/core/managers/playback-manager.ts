import { isWorkerSurfaceSession } from "@/lib/headless/worker-surface-session";
import type { EditorCore } from "@/core";
import type { MediaSource } from "@rimecut/api";
import {
	videoCache,
	type NativePreviewClock,
} from "@/services/video-cache/service";
import { getSceneVideoInstanceKey } from "@/services/renderer/scene-video-instances";
import { needsPanoramaAnalysisLuma } from "@/services/renderer/video-cache-resolver";
import { getClipTimeAtSourceTime, getSourceTimeAtClipTime } from "@/lib/retime";
import type { RetimeConfig } from "@/lib/timeline";
import {
	addMediaTime,
	TICKS_PER_SECOND,
	clampMediaTime,
	mediaTimeFromSeconds,
	ZERO_MEDIA_TIME,
	type FrameRate,
	type MediaTime,
} from "@/lib/wasm";
import type { TScene } from "@/lib/timeline/types";
import type { WorkerSurfaceSession } from "@/lib/headless/worker-adapter";
import type { VideoTrack } from "@/lib/timeline";
import { isEditorOperationLocked } from "@/lib/editor-operation-lock";

/** The main-track video element currently gating the playback clock. */
interface VideoClockSource {
	/** Raw element id, for UI/current-selection comparisons only. */
	elementId: string;
	/** Qualified decoder occurrence owned by the Rust video inventory. */
	instanceKey?: string;
	mediaId: string;
	timeOffset: number;
	durationTicks: number;
	trimStart: number;
	retime?: RetimeConfig;
	stitchMode?: unknown;
}

export function shouldAwaitSoughtFrame({
	isPlaying,
}: {
	isPlaying: boolean;
}): boolean {
	return isPlaying;
}
export class PlaybackManager {
	private isPlaying = false;
	private currentTime = 0 as MediaTime;
	private volume = 1;
	private muted = false;
	private previousVolume = 1;
	/** Frame number last delivered to update listeners (frame-aligned gating). */
	private lastNotifiedFrame = -1;
	private isScrubbing = false;
	private listeners = new Set<() => void>();
	private updateListeners = new Set<(time: MediaTime) => void>();
	private seekListeners = new Set<(time: MediaTime) => void>();
	private playbackTimer: number | null = null;
	private playbackStartWallTime = 0;
	private playbackStartTime = 0 as MediaTime;
	private lastClockRafTimestamp: number | null = null;
	private timelineScopeBound = false;
	private awaitingRenderSync = false;
	private readonly prewarmedElementIds = new Set<string>();

	constructor(private editor: EditorCore) {}

	bindTimelineScope(): void {
		if (this.timelineScopeBound) {
			return;
		}

		const reconcile = () => {
			this.reconcileTimelineScope();
		};
		this.editor.timeline.subscribe(reconcile);
		this.editor.scenes.subscribe(reconcile);
		this.timelineScopeBound = true;
		this.reconcileTimelineScope();
	}

	play(): void {
		if (isEditorOperationLocked()) return;
		const maxTime = this.editor.timeline.getTotalDuration();
		if (maxTime <= 0) {
			return;
		}

		if (this.currentTime >= maxTime) {
			this.seek({ time: ZERO_MEDIA_TIME });
		}

		this.awaitingRenderSync = true;
		this.lastClockRafTimestamp = null;
		this.isPlaying = true;
		videoCache.setPlaybackActive(true);
		void this.prewarmCurrentVideoClip().finally(() => {
			if (this.isPlaying) {
				void this.prewarmAdjacentVideoClip();
			}
		});
		this.startTimer();
		this.notify();
	}

	pause(): void {
		const wasPlaying = this.isPlaying;
		this.isPlaying = false;
		this.lastClockRafTimestamp = null;
		videoCache.setPlaybackActive(false);
		this.stopTimer();
		this.notify();
		if (wasPlaying) {
			const pausedTime = this.getCurrentTime();
			this.notifyUpdate(pausedTime);
			this.dispatchUpdateEvent(pausedTime);
		}
	}

	toggle(): void {
		if (isEditorOperationLocked()) return;
		if (this.isPlaying) {
			this.pause();
		} else {
			this.play();
		}
	}

	seek({ time }: { time: MediaTime }): void {
		if (isEditorOperationLocked()) return;
		if (!Number.isFinite(time)) {
			// Non-finite seek input (corrupted persisted playhead, agent tool
			// argument, or API misuse) previously propagated NaN into
			// formatTimecode and crashed the React tree. Recover to 0 and warn
			// instead of masking the failure silently.
			console.warn(
				`[playback] seek ignored non-finite time (${String(time)}); resetting playhead to 0`,
			);
			time = ZERO_MEDIA_TIME;
		}
		this.prewarmedElementIds.clear();
		const wasPlaying = this.isPlaying;
		videoCache.cancelPendingSeeks();
		this.currentTime = this.clampTimeToTimeline(time);
		const workerClockSession = this.getWorkerDecodeClockSession();
		if (workerClockSession) {
			const clockSource = this.findVideoClockSource(this.currentTime);
			workerClockSession.setDecodeClockMediaId(
				clockSource?.mediaId ?? null,
				clockSource?.instanceKey,
			);
		}
		if (
			wasPlaying &&
			workerClockSession &&
			this.decodeClockWarmedForTime !== (this.currentTime as number)
		) {
			// cancelPendingSeeks resets the worker decode pipeline, which then
			// re-fills from its pre-seek position. While playback runs, the
			// decode clamp maps that stale held frame back to a timeline limit
			// far behind the new playhead, pinning it at the seek point forever.
			// Point the pipeline at the seek target's source time immediately;
			// the clamp then tracks the freshly filled buffer instead.
			this.decodeClockWarmedForTime = this.currentTime as number;
			void this.warmWorkerDecodeClockTo(this.currentTime).catch(() => {
				this.decodeClockWarmedForTime = null;
			});
		}
		if (shouldAwaitSoughtFrame({ isPlaying: wasPlaying })) {
			this.awaitingRenderSync = true;
			const now = performance.now();
			this.playbackStartWallTime = now;
			this.playbackStartTime = this.currentTime;
		}
		this.lastNotifiedFrame = -1;
		this.lastClockRafTimestamp = null;
		this.notify();
		this.notifySeek(this.currentTime);
		this.dispatchSeekEvent(this.currentTime);
	}

	setVolume({ volume }: { volume: number }): void {
		const clampedVolume = Math.max(0, Math.min(1, volume));
		this.volume = clampedVolume;
		this.muted = clampedVolume === 0;
		if (clampedVolume > 0) {
			this.previousVolume = clampedVolume;
		}
		this.notify();
	}

	mute(): void {
		if (this.volume > 0) {
			this.previousVolume = this.volume;
		}
		this.muted = true;
		this.volume = 0;
		this.notify();
	}

	unmute(): void {
		this.muted = false;
		this.volume = this.previousVolume;
		this.notify();
	}

	toggleMute(): void {
		if (this.muted) {
			this.unmute();
		} else {
			this.mute();
		}
	}

	getIsPlaying(): boolean {
		return this.isPlaying;
	}

	getCurrentTime(): MediaTime {
		return Math.round(this.currentTime) as MediaTime;
	}

	getVolume(): number {
		return this.volume;
	}

	isMuted(): boolean {
		return this.muted;
	}
	setScrubbing({ isScrubbing }: { isScrubbing: boolean }): void {
		if (isEditorOperationLocked()) return;
		if (isScrubbing && !this.isScrubbing) videoCache.cancelPendingSeeks();
		this.isScrubbing = isScrubbing;
		videoCache.setScrubbing(isScrubbing);
		videoCache.setPlaybackActive(isScrubbing ? false : this.isPlaying);
		this.notify();
	}

	getIsScrubbing(): boolean {
		return this.isScrubbing;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onUpdate(listener: (time: MediaTime) => void): () => void {
		this.updateListeners.add(listener);
		return () => this.updateListeners.delete(listener);
	}

	onSeek(listener: (time: MediaTime) => void): () => void {
		this.seekListeners.add(listener);
		return () => this.seekListeners.delete(listener);
	}

	private reconcileTimelineScope(): void {
		const maxTime = this.editor.timeline.getTotalDuration();
		const nextTime = this.clampTimeToTimeline(this.currentTime);
		const shouldPause = this.isPlaying && nextTime >= maxTime;
		const timeChanged = nextTime !== this.currentTime;

		if (!timeChanged && !shouldPause) {
			return;
		}

		if (shouldPause) {
			this.isPlaying = false;
			this.stopTimer();
		}

		this.currentTime = nextTime;
		this.notify();

		if (timeChanged) {
			this.notifySeek(this.currentTime);
			this.dispatchSeekEvent(this.currentTime);
		}
	}

	private notify(): void {
		this.listeners.forEach((fn) => {
			fn();
		});
	}

	private notifyUpdate(time: MediaTime): void {
		this.updateListeners.forEach((fn) => {
			fn(time);
		});
	}

	private notifySeek(time: MediaTime): void {
		this.seekListeners.forEach((fn) => {
			fn(time);
		});
	}

	private startTimer(): void {
		if (this.playbackTimer) {
			cancelAnimationFrame(this.playbackTimer);
		}

		const now = performance.now();
		this.playbackStartWallTime = now;
		this.playbackStartTime = this.currentTime;
		this.updateTime();
	}

	private stopTimer(): void {
		if (this.playbackTimer) {
			cancelAnimationFrame(this.playbackTimer);
			this.playbackTimer = null;
		}
	}

	holdForRender(): void {
		if (this.isPlaying) this.awaitingRenderSync = true;
	}

	syncPlaybackOrigin(): void {
		if (!this.awaitingRenderSync) return;
		this.awaitingRenderSync = false;
		this.lastClockRafTimestamp = null;
		const now = performance.now();
		this.playbackStartWallTime = now;
		this.playbackStartTime = this.currentTime;
	}

	/**
	 * Advance the playback clock for the current animation frame before preview
	 * rendering reads `getCurrentTime()`. Deduplicated by `rafTimestamp` so the
	 * manager's own `requestAnimationFrame` callback in the same VSync tick does
	 * not double-step, eliminating the extra stale-timestamp render + continuation
	 * cycle caused when `useRafLoop` registers ahead of `PlaybackManager.play()`.
	 */
	syncClockForRafFrame(rafTimestamp: number): void {
		if (!this.isPlaying) return;
		this.stepPlaybackClock(rafTimestamp);
	}

	private updateTime = (rafTimestamp?: number): void => {
		if (!this.isPlaying) return;
		const keepRunning = this.stepPlaybackClock(rafTimestamp);
		if (keepRunning && this.isPlaying) {
			this.playbackTimer = requestAnimationFrame(this.updateTime);
		}
	};

	private stepPlaybackClock(rafTimestamp?: number): boolean {
		if (!this.isPlaying) return false;
		if (
			typeof rafTimestamp === "number" &&
			Number.isFinite(rafTimestamp) &&
			this.lastClockRafTimestamp === rafTimestamp
		) {
			return true;
		}
		if (typeof rafTimestamp === "number" && Number.isFinite(rafTimestamp)) {
			this.lastClockRafTimestamp = rafTimestamp;
		}

		if (this.awaitingRenderSync) {
			return true;
		}

		const fps = this.editor.project.getActive()?.settings.fps;
		const elapsedSeconds =
			(performance.now() - this.playbackStartWallTime) / 1000;
		const rawTime = addMediaTime({
			a: this.playbackStartTime,
			b: mediaTimeFromSeconds({ seconds: elapsedSeconds }),
		});

		// §4.1 F2: when decoder lags, freeze playhead at decodeLimit and
		// re-anchor the wall-clock origin so no catch-up debt accumulates.
		// pullAtTime gates on frameCoversTime (not wall-clock delta), so
		// re-anchor here doesn't cause the old 30-55fps jitter.
		// Rust ticks preserve the wall clock between project frame boundaries.
		// Rounding after each source re-anchor creates a periodic extra wait
		// when source and project rates differ. Frame-rate notifications below
		// remain bounded independently of this monotonic source frontier.
		let newTime = rawTime < this.currentTime ? this.currentTime : rawTime;
		const clockSource = this.findVideoClockSource(this.currentTime);
		const workerClockSession = this.getWorkerDecodeClockSession();
		if (workerClockSession) {
			// Keep the worker informed which media drives the clock so its render
			// responses can report that pipeline's held source-time back.
			workerClockSession.setDecodeClockMediaId(
				clockSource?.mediaId ?? null,
				clockSource?.instanceKey,
			);
		}
		const nativePreviewClock =
			!workerClockSession && clockSource
				? videoCache.getNativePreviewClock(
						clockSource.mediaId,
						clockSource.instanceKey,
					)
				: null;
		const decodeLimit = workerClockSession
			? this.computeWorkerDecodeLimit({
					fps: fps ?? null,
					clockSource,
					session: workerClockSession,
				})
			: this.computeDecodeLimit({
					fps: fps ?? null,
					source: clockSource,
					nativePreviewClock,
				});
		if (decodeLimit !== null && decodeLimit < newTime) {
			newTime =
				decodeLimit < this.currentTime
					? (this.currentTime as MediaTime)
					: decodeLimit;
			this.playbackStartTime = newTime;
			this.playbackStartWallTime = performance.now();
		}

		const maxTime = this.editor.timeline.getTotalDuration();

		if (newTime >= maxTime) {
			this.currentTime = maxTime;
			this.pause();
			this.notify();
			this.notifySeek(maxTime);
			this.dispatchSeekEvent(maxTime);
			return false;
		}

		this.currentTime = newTime;
		void this.prewarmAdjacentVideoClip();
		// Frame-align update notifications: the rAF loop runs at display rate
		// (120Hz+), but every update listener is either a React setState
		// (timecode, plugin hosts) or a per-frame DOM sync. Notifying at rAF
		// rate re-renders the whole app skeleton 120x/s — under GPU-bound
		// playback (panorama keyframes) that steals main-thread time and drops
		// rAF itself. Project frame rate is the semantic resolution of the
		// playhead; fire listeners only when the frame number changes. Seek
		// listeners still fire immediately (notifySeek is not throttled).
		if (fps) {
			const frame = Math.floor(
				(newTime as number) /
					((TICKS_PER_SECOND * fps.denominator) / fps.numerator),
			);
			if (frame !== this.lastNotifiedFrame) {
				this.lastNotifiedFrame = frame;
				this.notifyUpdate(newTime);
				this.dispatchUpdateEvent(newTime);
			}
		} else {
			this.notifyUpdate(newTime);
			this.dispatchUpdateEvent(newTime);
		}
		return true;
	}

	/**
	 * The timeline time (ticks) of the frame the driving main-track video has
	 * actually decoded, or null when no video gates the clock (audio/image/text
	 * only, a main-track gap, or the video hasn't produced a frame yet → fall
	 * back to wall-clock).
	 *
	 * Maps the SyncBuffer's held source-time back through the active clip's
	 * trim + retime to a timeline position.
	 */
	private computeDecodeLimit({
		fps,
		source,
		nativePreviewClock,
	}: {
		fps: FrameRate | null;
		source: VideoClockSource | null;
		nativePreviewClock?: NativePreviewClock | null;
	}): MediaTime | null {
		if (!source) return null;

		if (nativePreviewClock) {
			return this.bufferedDecodeLimit({
				source,
				fps,
				...nativePreviewClock,
			});
		}
		const heldSeconds = videoCache.getHeldFrameSourceSeconds(
			source.mediaId,
			source.instanceKey,
		);
		if (heldSeconds === null) return null;

		return this.bufferedDecodeLimit({
			source,
			fps,
			heldSeconds,
			readySeconds: heldSeconds,
			sourceEnded: videoCache.isPipelineEos(source.mediaId, source.instanceKey),
		});
	}

	private timelineTimeForSource(
		source: VideoClockSource,
		seconds: number,
		round: "nearest" | "ceil" = "nearest",
	): MediaTime {
		const heldSourceTicks =
			round === "ceil" && Number.isFinite(seconds)
				? ((Math.ceil(seconds * TICKS_PER_SECOND - 1e-9) + 0) as MediaTime)
				: mediaTimeFromSeconds({ seconds });
		const clipTicks = getClipTimeAtSourceTime({
			sourceTime: (heldSourceTicks as number) - source.trimStart,
			retime: source.retime,
			sourceStart: source.trimStart,
		});
		const timelineTicks = source.timeOffset + clipTicks;
		return (
			round === "ceil" && Number.isFinite(timelineTicks)
				? Math.ceil(timelineTicks - 1e-9) + 0
				: timelineTicks
		) as MediaTime;
	}

	/**
	 * Fix 1b: decode clamp for the worker-surface path. The worker reports the
	 * held source-time of the media driving the clock; this mirrors
	 * computeDecodeLimit but reads that report instead of the main-thread
	 * VideoCache (which has no pipeline in worker mode).
	 */
	private computeWorkerDecodeLimit({
		fps,
		clockSource,
		session,
	}: {
		fps: FrameRate | null;
		clockSource: VideoClockSource | null;
		session: WorkerSurfaceSession | null;
	}): MediaTime | null {
		if (!clockSource || !session) return null;
		const heldSeconds = session.getDecodeHeldSourceSeconds(
			clockSource.mediaId,
			clockSource.instanceKey,
		);
		if (heldSeconds === null) return null;
		return this.bufferedDecodeLimit({
			source: clockSource,
			fps,
			heldSeconds,
			readySeconds: heldSeconds,
			sourceEnded: session.getDecodeClockFeedEos(
				clockSource.mediaId,
				clockSource.instanceKey,
			),
		});
	}

	private bufferedDecodeLimit({
		source,
		fps,
		heldSeconds,
		readySeconds,
		sourceEnded,
	}: NativePreviewClock & {
		source: VideoClockSource;
		fps: FrameRate | null;
	}): MediaTime | null {
		const heldTime = this.timelineTimeForSource(source, heldSeconds);
		// Ceiling-align the decode frontier so tick quantization never rounds
		// `readySeconds` down into the held picture's `[timestamp, end - 1e-6)`
		// validity interval (e.g. 59.94 fps 90 kHz MP4 or VFR durations).
		const readyTime = this.timelineTimeForSource(source, readySeconds, "ceil");
		const clipEndTicks = source.timeOffset + source.durationTicks;
		const frameTicks = fps
			? (TICKS_PER_SECOND * fps.denominator) / fps.numerator
			: 1;
		// Boundary release: once the decoder has reached this clip's final
		// frame, clamping would deadlock the clock — the playhead can never
		// cross into the next clip, so the clock source never switches and
		// the held time never advances again. Release the clamp within one
		// frame of the clip end and let the next clip's decode report take
		// over.
		if (clipEndTicks - (heldTime as number) <= frameTicks) return null;
		// Source-exhaustion release: the clip's declared duration can outlive
		// its media (trimmed splits, re-timed placements, imported metadata
		// mismatches). Keep clamping while buffered frames remain
		// ahead; release once the playhead reaches the last reachable frame.
		if (
			sourceEnded &&
			(this.currentTime as number) >= (readyTime as number) - frameTicks
		) {
			return null;
		}
		// Keep the source frontier after core retime/tick conversion. Rounding
		// down to the project grid can freeze requests inside the held picture.
		return readyTime;
	}

	/** Decode routing follows the surface actually attached by Preview. */
	private getWorkerDecodeClockSession(): WorkerSurfaceSession | null {
		const session = this.editor.getHeadlessSession();
		if (!session || !isWorkerSurfaceSession(session)) return null;
		return this.editor.renderer.previewSurface.isReady(session)
			? session
			: null;
	}

	/** Prepare pixels through the same attached owner that drives preview. */
	async warmVideoFrame(request: {
		mediaId: string;
		source: MediaSource;
		time: number;
		instanceKey?: string;
	}): Promise<boolean> {
		const worker = this.getWorkerDecodeClockSession();
		if (!worker) {
			const session = this.editor.getHeadlessSession();
			return session && this.editor.renderer.previewSurface.isAttaching(session)
				? false
				: videoCache.warmUp(request);
		}

		const warmed = await worker.warmUp({
			mediaId: request.mediaId,
			time: request.time,
			instanceKey: request.instanceKey,
		});
		// A completed warm on a retired owner must not certify the replacement.
		return warmed && this.getWorkerDecodeClockSession() === worker;
	}

	private collectPrewarmVideoTracks(scene: TScene): VideoTrack[] {
		const tracks: VideoTrack[] = [];
		if (!scene.tracks.main.hidden) {
			tracks.push(scene.tracks.main);
		}
		for (const overlay of scene.tracks.overlay ?? []) {
			if (
				(overlay.type === undefined || overlay.type === "video") &&
				!overlay.hidden
			) {
				tracks.push(overlay as VideoTrack);
			}
		}
		return tracks;
	}

	private async prewarmCurrentVideoClip(): Promise<void> {
		if ((this.currentTime as number) !== 0) return;
		const scene =
			this.editor.scenes.getActiveSceneOrNull?.() ??
			(() => {
				try {
					return this.editor.scenes.getActiveScene();
				} catch {
					return null;
				}
			})();
		if (!scene) return;
		const nowTicks = this.currentTime as number;
		const targets: Array<{
			trackId: string;
			element: VideoTrack["elements"][number] & { type: "video" };
		}> = [];
		for (const track of this.collectPrewarmVideoTracks(scene)) {
			for (const element of track.elements) {
				if (element.type !== "video" || element.hidden) continue;
				const start = element.startTime as number;
				const end = start + (element.duration as number);
				if (nowTicks >= start && nowTicks < end) {
					targets.push({ trackId: track.id, element });
				}
			}
		}
		if (targets.length === 0) return;

		const workerSession = this.getWorkerDecodeClockSession();
		const session = workerSession ? null : this.editor.getHeadlessSession();
		if (
			!workerSession &&
			session &&
			this.editor.renderer?.previewSurface.isAttaching(session)
		) {
			return;
		}
		const assets = this.editor.media.getAssets();
		for (const { trackId, element } of targets) {
			const asset = assets.find(
				(candidate) => candidate.id === element.mediaId,
			);
			if (!asset) continue;
			const clipTicks = nowTicks - (element.startTime as number);
			const sourceTicks =
				(element.trimStart as number) +
				getSourceTimeAtClipTime({
					clipTime: clipTicks,
					retime: element.retime,
					sourceStart: element.trimStart as number,
				});
			const warmUpTime = sourceTicks / TICKS_PER_SECOND;
			const instanceKey = getSceneVideoInstanceKey(scene, trackId, element.id);
			try {
				if (workerSession) {
					await workerSession.warmUp({
						mediaId: asset.id,
						time: warmUpTime,
						instanceKey,
					});
				} else {
					await videoCache.warmUp({
						mediaId: asset.id,
						source: asset.source,
						time: warmUpTime,
						instanceKey,
						analysisLuma: needsPanoramaAnalysisLuma(
							asset,
							element.params?.["panorama.stitchMode"],
						),
					});
				}
			} catch {
				// The first render still owns the authoritative retry path.
			}
		}
	}

	/**
	 * Lead time before an upcoming clip needs its first frame. A cold decode
	 * pipeline (demux + probe + decoder configure + first seek) measured ~2s
	 * on this repository's fixtures; 3s keeps headroom without holding a
	 * second pipeline alive for long stretches.
	 */
	private static readonly PREWARM_LEAD_SECONDS = 3;
	/**
	 * Upper bound on simultaneously prewarmed decode pipelines. Each warmed
	 * pipeline holds an NV12 FIFO share of the global GPU budget; unbounded
	 * concurrent warms on clip-dense timelines oversubscribe VRAM and OOM the
	 * device. Two prewarmed pipelines (plus the active one) cover the common
	 * rapid-cut window while keeping the budget registry in control.
	 */
	private static readonly MAX_PREWARMED_PIPELINES = 2;
	private prewarmInFlight = false;

	private async prewarmAdjacentVideoClip(): Promise<void> {
		if (this.prewarmInFlight) return;
		this.prewarmInFlight = true;
		try {
			await this.prewarmAdjacentVideoClipInner();
		} finally {
			this.prewarmInFlight = false;
		}
	}

	private async prewarmAdjacentVideoClipInner(): Promise<void> {
		const scene = this.editor.scenes.getActiveSceneOrNull?.();
		if (!scene) return;
		const nowTicks = this.currentTime as number;
		const current = this.findVideoClockSource(this.currentTime);
		const upcoming: Array<{
			track: VideoTrack;
			element: VideoTrack["elements"][number] & { type: "video" };
			key: string;
		}> = [];
		for (const track of this.collectPrewarmVideoTracks(scene)) {
			const isMain = track === scene.tracks.main;
			for (const element of track.elements) {
				if (element.type !== "video" || element.hidden) continue;
				if (isMain && element.id === current?.elementId) continue;
				const start = element.startTime as number;
				const end = start + (element.duration as number);
				if (nowTicks === 0 && nowTicks >= start && nowTicks < end) continue;
				if (start < nowTicks) continue;
				upcoming.push({
					track,
					element,
					key: `${track.id}:${element.id}`,
				});
			}
		}
		upcoming.sort(
			(a, b) =>
				(a.element.startTime as number) - (b.element.startTime as number),
		);
		const leadTicks = PlaybackManager.PREWARM_LEAD_SECONDS * TICKS_PER_SECOND;
		// Warm EVERY clip starting inside the lead window, not just the first:
		// dense multi-clip timelines otherwise cross each boundary on a cold
		// pipeline (the previous single-element guard serialized them), which
		// is the observed low frame rate right after pressing play.
		const warmTargets = upcoming.filter(({ track, element, key }) => {
			if ((element.startTime as number) - nowTicks > leadTicks) return false;
			const incomingTransition = track.transitions?.find(
				(transition) =>
					transition.enabled && transition.elementBId === element.id,
			);
			const visibleStart =
				(element.startTime as number) -
				(incomingTransition ? (incomingTransition.duration as number) : 0);
			if (visibleStart - nowTicks > leadTicks) return false;
			if (
				nowTicks >=
				(element.startTime as number) + (element.duration as number)
			)
				return false;
			return !this.prewarmedElementIds.has(key);
		});
		if (warmTargets.length === 0) return;
		for (const target of warmTargets) this.prewarmedElementIds.add(target.key);

		// OOM guard: every warm-up builds a decode pipeline (NV12 FIFO sized
		// by the shared GPU budget registry). Warming all upcoming clips at
		// once oversubscribes VRAM on dense timelines before the budget
		// registry even shrinks the caps. Stagger to a small concurrency; the
		// clips beyond the cap warm on later ticks as slots free.
		const queue = [...warmTargets];
		const concurrency = Math.min(
			PlaybackManager.MAX_PREWARMED_PIPELINES,
			queue.length,
		);
		await Promise.all(
			Array.from({ length: concurrency }, async () => {
				for (;;) {
					const next = queue.shift();
					if (!next) return;
					await this.warmOneClip(scene, next.track.id, next.element, next.key);
				}
			}),
		);
	}

	private async warmOneClip(
		scene: TScene,
		trackId: string,
		element: VideoTrack["elements"][number],
		prewarmKey: string,
	): Promise<void> {
		if (element.type !== "video") return;
		const next = element;
		const asset = this.editor.media
			.getAssets()
			.find((candidate) => candidate.id === next.mediaId);
		if (!asset) return;
		const warmUpTime = (next.trimStart as number) / TICKS_PER_SECOND;
		const instanceKey = getSceneVideoInstanceKey(scene, trackId, next.id);
		// Worker-surface mode decodes inside the render worker; warming the
		// main-thread cache there builds a pipeline nothing consumes. Route by
		// the same worker-surface session that owns preview rendering.
		const workerSession = this.getWorkerDecodeClockSession();
		const session = workerSession ? null : this.editor.getHeadlessSession();
		if (
			!workerSession &&
			session &&
			this.editor.renderer?.previewSurface.isAttaching(session)
		) {
			this.prewarmedElementIds.delete(prewarmKey);
			return;
		}
		try {
			const warmed = workerSession
				? await workerSession.warmUp({
						mediaId: asset.id,
						time: warmUpTime,
						instanceKey,
					})
				: await videoCache.warmUp({
						mediaId: asset.id,
						source: asset.source,
						time: warmUpTime,
						instanceKey,
						analysisLuma: needsPanoramaAnalysisLuma(
							asset,
							next.params?.["panorama.stitchMode"],
						),
					});
			// warmUp resolves false when the pipeline could not be built
			// (unreadable source, transient init failure). Clear the one-shot
			// guard so the next tick retries instead of assuming success and
			// stalling at the clip boundary.
			if (!warmed) this.prewarmedElementIds.delete(prewarmKey);
		} catch {
			this.prewarmedElementIds.delete(prewarmKey);
		}
	}

	/** Guards against re-warming the same seek target from repeated seeks. */
	private decodeClockWarmedForTime: number | null = null;

	private async warmWorkerDecodeClockTo(
		timelineTime: MediaTime,
	): Promise<void> {
		const session = this.getWorkerDecodeClockSession();
		if (!session) return;
		const clockSource = this.findVideoClockSource(timelineTime);
		if (!clockSource) return;
		const asset = this.editor.media
			.getAssets()
			.find((candidate) => candidate.id === clockSource.mediaId);
		if (!asset) return;
		const clipTicks = (timelineTime as number) - clockSource.timeOffset;
		const sourceTicks =
			clockSource.trimStart +
			getSourceTimeAtClipTime({
				clipTime: clipTicks,
				retime: clockSource.retime,
				sourceStart: clockSource.trimStart,
			});
		await session.warmUp({
			mediaId: asset.id,
			time: sourceTicks / TICKS_PER_SECOND,
			instanceKey: clockSource.instanceKey,
		});
	}
	/**
	 * The main-track video element covering `timelineTime`, as a clock source.
	 * Only main-track video gates playback; overlays/audio/images run at
	 * wall-clock. Returns null if no main-track video is active.
	 */
	private findVideoClockSource(
		timelineTime: MediaTime,
	): VideoClockSource | null {
		let scene: TScene;
		try {
			scene = this.editor.scenes.getActiveScene();
		} catch {
			return null;
		}
		const t = timelineTime as number;
		for (const el of scene.tracks.main.elements) {
			if (el.type !== "video") continue;
			const start = el.startTime as number;
			const end = start + (el.duration as number);
			if (t >= start && t < end) {
				return {
					elementId: el.id,
					instanceKey: getSceneVideoInstanceKey(
						scene,
						scene.tracks.main.id,
						el.id,
					),
					mediaId: el.mediaId,
					timeOffset: el.startTime as number,
					durationTicks: el.duration as number,
					trimStart: el.trimStart as number,
					retime: el.retime,
					stitchMode: el.params?.["panorama.stitchMode"],
				};
			}
		}
		return null;
	}

	private clampTimeToTimeline(time: MediaTime): MediaTime {
		const maxTime = this.editor.timeline.getTotalDuration();
		return clampMediaTime({ time, min: ZERO_MEDIA_TIME, max: maxTime });
	}

	private dispatchSeekEvent(time: MediaTime): void {
		if (typeof window === "undefined") {
			return;
		}

		window.dispatchEvent(
			new CustomEvent("playback-seek", {
				detail: { time },
			}),
		);
	}

	private dispatchUpdateEvent(time: MediaTime): void {
		if (typeof window === "undefined") {
			return;
		}

		window.dispatchEvent(
			new CustomEvent("playback-update", {
				detail: { time },
			}),
		);
	}
}
