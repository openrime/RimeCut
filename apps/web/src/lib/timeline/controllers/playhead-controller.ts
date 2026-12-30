import type {
	MouseEvent as ReactMouseEvent,
	TouchEvent as ReactTouchEvent,
} from "react";
import type { FrameRate } from "rimecut-wasm";
import {
	clampMediaTime,
	mediaTime,
	roundMediaTime,
	snapSeekMediaTime,
	TICKS_PER_SECOND,
	ZERO_MEDIA_TIME,
	type MediaTime,
} from "@/lib/wasm";
import {
	buildTimelineSnapPoints,
	getTimelineSnapThresholdInTicks,
	resolveTimelineSnap,
	type SnapPoint,
} from "@/lib/timeline/snap-utils";
import { getBookmarkSnapPoints } from "@/lib/timeline/bookmarks-snap-source";
import { getElementEdgeSnapPoints } from "@/lib/timeline/element-snap-source";
import { getAnimationKeyframeSnapPointsForTimeline } from "@/lib/animation/timeline-snap-points";
import {
	getCenteredLineLeft,
	timelineTimeToPixels,
	timelineTimeToSnappedPixels,
} from "@/lib/timeline";
import { BASE_TIMELINE_PIXELS_PER_SECOND } from "@/lib/timeline/scale";
import type { Bookmark, SceneTracks } from "@/lib/timeline";

// --- Session ---

interface ScrubSession {
	kind: "scrubbing";
	/** True when scrub started from a ruler click (not the playhead handle). */
	didStartFromRuler: boolean;
	/** True once the mouse has moved during a ruler drag. */
	hasMoved: boolean;
	/** Most recent frame-snapped time set by scrub(). */
	currentTime: MediaTime | null;
	/** Cached snap points — built once per session, reused on every mousemove. */
	snapPointCache: SnapPoint[] | null;
}

type Session = { kind: "idle" } | ScrubSession;

// --- Config ---

export interface PlayheadConfig {
	zoomLevel: number;
	duration: MediaTime;
	getActiveProjectFps: () => FrameRate | null;
	isSnappingEnabled?: () => boolean;
	isShiftHeld: () => boolean;
	getIsPlaying: () => boolean;
	getRulerEl: () => HTMLDivElement | null;
	getRulerScrollEl: () => HTMLDivElement | null;
	getTracksScrollEl: () => HTMLDivElement | null;
	getPlayheadEl: () => HTMLDivElement | null;
	getSceneTracks: () => SceneTracks;
	getSceneBookmarks: () => Bookmark[];
	seek: (time: MediaTime) => void;
	setScrubbing: (isScrubbing: boolean) => void;
	setTimelineViewState: (viewState: {
		zoomLevel: number;
		scrollLeft: number;
		playheadTime: MediaTime;
	}) => void;
}

export interface PlayheadConfigRef {
	readonly current: PlayheadConfig;
}

// --- Pure helpers (px → logical) ---

function pixelToTime({
	clientX,
	rulerEl,
	zoomLevel,
	duration,
}: {
	clientX: number;
	rulerEl: HTMLDivElement;
	zoomLevel: number;
	duration: MediaTime;
}): MediaTime {
	const rulerRect = rulerEl.getBoundingClientRect();
	const contentWidth = timelineTimeToPixels({ time: duration, zoomLevel });
	const clampedX = Math.max(
		0,
		Math.min(contentWidth, clientX - rulerRect.left),
	);
	const seconds = Math.max(
		0,
		Math.min(
			duration / TICKS_PER_SECOND,
			clampedX / (BASE_TIMELINE_PIXELS_PER_SECOND * zoomLevel),
		),
	);
	return mediaTime({ ticks: Math.round(seconds * TICKS_PER_SECOND) });
}

// --- Controller ---

export class PlayheadController {
	private lastMouseClientX = 0;

	private session: Session = { kind: "idle" };
	private readonly configRef: PlayheadConfigRef;

	constructor(deps: { configRef: PlayheadConfigRef }) {
		this.configRef = deps.configRef;
		this.onPlayheadMouseDown = this.onPlayheadMouseDown.bind(this);
		this.onPlayheadTouchStart = this.onPlayheadTouchStart.bind(this);
		this.onRulerMouseDown = this.onRulerMouseDown.bind(this);
		this.onRulerTouchStart = this.onRulerTouchStart.bind(this);
		this.handleMouseMove = this.handleMouseMove.bind(this);
		this.handleMouseUp = this.handleMouseUp.bind(this);
		this.handleTouchMove = this.handleTouchMove.bind(this);
		this.handleTouchEnd = this.handleTouchEnd.bind(this);
	}

	private get config(): PlayheadConfig {
		return this.configRef.current;
	}

	get isActive(): boolean {
		return this.session.kind !== "idle";
	}

	getLastMouseClientX(): number {
		return this.lastMouseClientX;
	}

	destroy(): void {
		this.deactivate();
	}

	// --- Public event handlers (bound, stable references) ---

	onPlayheadMouseDown(event: ReactMouseEvent): void {
		event.preventDefault();
		event.stopPropagation();
		this.session = {
			kind: "scrubbing",
			didStartFromRuler: false,
			hasMoved: false,
			currentTime: null,
			snapPointCache: null,
		};
		this.config.setScrubbing(true);
		this.scrub({ clientX: event.clientX, isElementSnappingEnabled: true });
		this.activate();
	}

	onRulerMouseDown(event: ReactMouseEvent): void {
		if (event.button !== 0) return;
		if (this.config.getPlayheadEl()?.contains(event.target as Node)) return;

		event.preventDefault();
		this.session = {
			kind: "scrubbing",
			didStartFromRuler: true,
			hasMoved: false,
			currentTime: null,
			snapPointCache: null,
		};
		this.config.setScrubbing(true);
		// No element-edge snapping on initial ruler click — avoids a jarring jump.
		this.scrub({ clientX: event.clientX, isElementSnappingEnabled: false });
		this.activate();
	}

	onPlayheadTouchStart(event: ReactTouchEvent): void {
		event.preventDefault();
		event.stopPropagation();
		const touch = event.touches[0];
		if (!touch) return;
		this.session = {
			kind: "scrubbing",
			didStartFromRuler: false,
			hasMoved: false,
			currentTime: null,
			snapPointCache: null,
		};
		this.config.setScrubbing(true);
		this.scrub({ clientX: touch.clientX, isElementSnappingEnabled: true });
		this.activateTouch();
	}

	onRulerTouchStart(event: ReactTouchEvent): void {
		if (this.config.getPlayheadEl()?.contains(event.target as Node)) return;
		const touch = event.touches[0];
		if (!touch) return;

		event.preventDefault();
		this.session = {
			kind: "scrubbing",
			didStartFromRuler: true,
			hasMoved: false,
			currentTime: null,
			snapPointCache: null,
		};
		this.config.setScrubbing(true);
		this.scrub({ clientX: touch.clientX, isElementSnappingEnabled: false });
		this.activateTouch();
	}

	// --- Public non-session methods ---

	/**
	 * Imperatively updates the playhead DOM element's `left` style.
	 * Called on scroll and playback events to avoid React re-renders
	 * during animation frame updates.
	 */
	updatePlayheadLeft(time: MediaTime): void {
		const playheadEl = this.config.getPlayheadEl();
		if (!playheadEl) return;

		const centerPixel = timelineTimeToSnappedPixels({
			time,
			zoomLevel: this.config.zoomLevel,
		});
		const scrollLeft = this.config.getRulerScrollEl()?.scrollLeft ?? 0;
		playheadEl.style.left = `${getCenteredLineLeft({ centerPixel }) - scrollLeft}px`;
	}

	/**
	 * Updates the playhead position and auto-scrolls to keep the playhead
	 * visible during playback.
	 */
	handlePlaybackUpdate(time: MediaTime): void {
		this.updatePlayheadLeft(time);

		// Auto-scroll only during playback, not while scrubbing.
		if (!this.config.getIsPlaying() || this.session.kind === "scrubbing")
			return;

		const rulerViewport = this.config.getRulerScrollEl();
		const tracksViewport = this.config.getTracksScrollEl();
		if (!rulerViewport || !tracksViewport) return;

		const playheadPixels = timelineTimeToPixels({
			time,
			zoomLevel: this.config.zoomLevel,
		});
		const viewportWidth = rulerViewport.clientWidth;
		const isOutOfView =
			playheadPixels < rulerViewport.scrollLeft ||
			playheadPixels > rulerViewport.scrollLeft + viewportWidth;

		if (isOutOfView) {
			const desiredScroll = Math.max(
				0,
				Math.min(
					rulerViewport.scrollWidth - viewportWidth,
					playheadPixels - viewportWidth / 2,
				),
			);
			rulerViewport.scrollLeft = tracksViewport.scrollLeft = desiredScroll;
		}
	}

	// --- Private ---

	private activate(): void {
		window.addEventListener("mousemove", this.handleMouseMove);
		window.addEventListener("mouseup", this.handleMouseUp);
	}

	private deactivate(): void {
		window.removeEventListener("mousemove", this.handleMouseMove);
		window.removeEventListener("mouseup", this.handleMouseUp);
		window.removeEventListener("touchmove", this.handleTouchMove);
		window.removeEventListener("touchend", this.handleTouchEnd);
	}

	private activateTouch(): void {
		window.addEventListener("touchmove", this.handleTouchMove, {
			passive: false,
		});
		window.addEventListener("touchend", this.handleTouchEnd);
	}

	/**
	 * Converts pointer position to a frame-snapped timeline time and seeks.
	 * `isElementSnappingEnabled` controls element-edge snapping; frame-level snapping
	 * is always applied.
	 */
	private scrub({
		clientX,
		isElementSnappingEnabled,
	}: {
		clientX: number;
		isElementSnappingEnabled: boolean;
	}): void {
		const ruler = this.config.getRulerEl();
		if (!ruler) return;

		const fps = this.config.getActiveProjectFps();
		if (!fps) return;

		const { zoomLevel, duration } = this.config;
		const rawTime = pixelToTime({
			clientX,
			rulerEl: ruler,
			zoomLevel,
			duration,
		});
		const frameTime = snapSeekMediaTime({ time: rawTime, duration, fps });

		const time = (() => {
			if (
				!isElementSnappingEnabled ||
				!(this.config.isSnappingEnabled?.() ?? true) ||
				this.config.isShiftHeld()
			)
				return frameTime;

			// Build snap points once per scrub session — timeline structure
			// doesn't change during a drag.
			if (this.session.kind === "scrubbing" && !this.session.snapPointCache) {
				this.session.snapPointCache = buildTimelineSnapPoints({
					sources: [
						() =>
							getElementEdgeSnapPoints({
								tracks: this.config.getSceneTracks(),
							}),
						() =>
							getBookmarkSnapPoints({
								bookmarks: this.config.getSceneBookmarks(),
							}),
						() =>
							getAnimationKeyframeSnapPointsForTimeline({
								tracks: this.config.getSceneTracks(),
							}),
					],
				});
			}
			const snapPoints =
				this.session.kind === "scrubbing" && this.session.snapPointCache
					? this.session.snapPointCache
					: buildTimelineSnapPoints({
							sources: [
								() =>
									getElementEdgeSnapPoints({
										tracks: this.config.getSceneTracks(),
									}),
								() =>
									getBookmarkSnapPoints({
										bookmarks: this.config.getSceneBookmarks(),
									}),
								() =>
									getAnimationKeyframeSnapPointsForTimeline({
										tracks: this.config.getSceneTracks(),
									}),
							],
						});
			// Measure snap proximity from the raw pointer time rather than the
			// frame-quantized time: at high zoom a single frame can exceed 2× the
			// pixel snap threshold, making sub-frame keyframes unreachable if the
			// pointer is rounded to a frame boundary first.
			const result = resolveTimelineSnap({
				targetTime: rawTime,
				snapPoints,
				maxSnapDistance: getTimelineSnapThresholdInTicks({ zoomLevel }),
			});
			return result.snapPoint
				? clampMediaTime({
						time: roundMediaTime({ time: result.snappedTime }),
						min: ZERO_MEDIA_TIME,
						max: duration,
					})
				: frameTime;
		})();

		if (this.session.kind === "scrubbing") {
			this.session.currentTime = time;
		}
		this.config.seek(time);
		this.lastMouseClientX = clientX;
	}

	private handleMouseMove(event: MouseEvent): void {
		if (this.session.kind !== "scrubbing") return;
		this.scrub({ clientX: event.clientX, isElementSnappingEnabled: true });
		if (this.session.didStartFromRuler) {
			this.session.hasMoved = true;
		}
	}

	private handleMouseUp(event: MouseEvent): void {
		if (this.session.kind !== "scrubbing") return;

		const session = this.session;
		this.config.setScrubbing(false);

		if (session.currentTime !== null) {
			this.config.seek(session.currentTime);
			this.config.setTimelineViewState({
				zoomLevel: this.config.zoomLevel,
				scrollLeft: this.config.getTracksScrollEl()?.scrollLeft ?? 0,
				playheadTime: session.currentTime,
			});
		}

		// Ruler click without drag: snap to clicked position on mouseup.
		if (session.didStartFromRuler && !session.hasMoved) {
			this.scrub({ clientX: event.clientX, isElementSnappingEnabled: false });
		}

		this.session = { kind: "idle" };
		this.deactivate();
	}

	private handleTouchMove(event: TouchEvent): void {
		if (this.session.kind !== "scrubbing") return;
		const touch = event.touches[0];
		if (!touch) return;
		event.preventDefault();
		this.scrub({ clientX: touch.clientX, isElementSnappingEnabled: true });
		if (this.session.didStartFromRuler) {
			this.session.hasMoved = true;
		}
	}

	private handleTouchEnd(_event: TouchEvent): void {
		if (this.session.kind !== "scrubbing") return;

		const session = this.session;
		this.config.setScrubbing(false);

		if (session.currentTime !== null) {
			this.config.seek(session.currentTime);
			this.config.setTimelineViewState({
				zoomLevel: this.config.zoomLevel,
				scrollLeft: this.config.getTracksScrollEl()?.scrollLeft ?? 0,
				playheadTime: session.currentTime,
			});
		}

		this.session = { kind: "idle" };
		this.deactivate();
	}
}
