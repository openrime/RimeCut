import { RETIME_SPEED_PATH } from "@/lib/animation/retime-channel";
import type { AnimationIntent } from "@/lib/headless/animation-intents";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { FrameRate } from "rimecut-wasm";
import { isRetimableElement } from "@/lib/timeline";
import {
	addMediaTime,
	clampMediaTime,
	type MediaTime,
	mediaTime,
	roundFrameTicks,
	snapSeekMediaTime,
	TICKS_PER_SECOND,
	ZERO_MEDIA_TIME,
} from "@/lib/wasm";
import { TIMELINE_DRAG_THRESHOLD_PX } from "@/components/editor/panels/timeline/interaction";
import { timelineTimeToSnappedPixels } from "@/lib/timeline";
import { getKeyframeById } from "@/lib/animation";
import type { SelectedKeyframeRef } from "@/lib/animation/types";
import type { TimelineElement } from "@/lib/timeline";
import { BASE_TIMELINE_PIXELS_PER_SECOND } from "@/lib/timeline/scale";

// --- Session ---

interface PendingSession {
	kind: "pending";
	keyframeRefs: SelectedKeyframeRef[];
	startMouseX: number;
	originalElement: TimelineElement;
}

interface ActiveSession {
	kind: "active";
	keyframeRefs: SelectedKeyframeRef[];
	startMouseX: number;
	deltaTicks: number;
	originalElement: TimelineElement;
}

type Session = { kind: "idle" } | PendingSession | ActiveSession;

// --- Public state ---

export interface KeyframeDragState {
	isDragging: boolean;
	draggingKeyframeIds: Set<string>;
	deltaTicks: number;
}

const IDLE_DRAG_STATE: KeyframeDragState = {
	isDragging: false,
	draggingKeyframeIds: new Set(),
	deltaTicks: 0,
};

// --- Config ---

export interface KeyframeDragConfig {
	zoomLevel: number;
	getFps: () => FrameRate | null;
	element: TimelineElement;
	displayedStartTime: MediaTime;
	selectedKeyframes: SelectedKeyframeRef[];
	isKeyframeSelected: (args: { keyframe: SelectedKeyframeRef }) => boolean;
	setKeyframeSelection: (args: { keyframes: SelectedKeyframeRef[] }) => void;
	toggleKeyframeSelection: (args: {
		keyframes: SelectedKeyframeRef[];
		isMultiKey: boolean;
	}) => void;
	selectKeyframeRange: (args: {
		orderedKeyframes: SelectedKeyframeRef[];
		targetKeyframes: SelectedKeyframeRef[];
		isAdditive: boolean;
	}) => void;
	editAnimationIntents: (args: {
		edits: readonly AnimationIntent[];
	}) => Promise<void>;
	seek: (args: { time: MediaTime }) => void;
	getTotalDuration: () => MediaTime;
}

export interface KeyframeDragConfigRef {
	readonly current: KeyframeDragConfig;
}

// --- Controller ---

export class KeyframeDragController {
	private session: Session = { kind: "idle" };
	// Persists through mouseup so the click handler can detect drag vs click
	private mouseDownX: number | null = null;
	private readonly subscribers = new Set<() => void>();
	private readonly configRef: KeyframeDragConfigRef;

	constructor(deps: { configRef: KeyframeDragConfigRef }) {
		this.configRef = deps.configRef;
		this.onKeyframeMouseDown = this.onKeyframeMouseDown.bind(this);
		this.onKeyframeClick = this.onKeyframeClick.bind(this);
		this.getVisualOffsetPx = this.getVisualOffsetPx.bind(this);
		this.handleMouseMove = this.handleMouseMove.bind(this);
		this.handleMouseUp = this.handleMouseUp.bind(this);
	}

	private get config(): KeyframeDragConfig {
		return this.configRef.current;
	}

	get isActive(): boolean {
		return this.session.kind !== "idle";
	}

	get keyframeDragState(): KeyframeDragState {
		if (this.session.kind !== "active") return IDLE_DRAG_STATE;
		return {
			isDragging: true,
			draggingKeyframeIds: new Set(
				this.session.keyframeRefs.map((kf) => kf.keyframeId),
			),
			deltaTicks: this.session.deltaTicks,
		};
	}

	subscribe(fn: () => void): () => void {
		this.subscribers.add(fn);
		return () => this.subscribers.delete(fn);
	}

	cancel(): void {
		this.mouseDownX = null;
		this.finishSession();
	}

	destroy(): void {
		this.deactivate();
		this.subscribers.clear();
	}

	onKeyframeMouseDown({
		event,
		keyframes,
	}: {
		event: ReactMouseEvent;
		keyframes: SelectedKeyframeRef[];
	}): void {
		event.preventDefault();
		event.stopPropagation();

		this.mouseDownX = event.clientX;

		const anySelected = keyframes.some((kf) =>
			this.config.isKeyframeSelected({ keyframe: kf }),
		);
		const isModifierKey = event.shiftKey || event.metaKey || event.ctrlKey;

		if (!anySelected && !isModifierKey) {
			this.config.setKeyframeSelection({ keyframes });
		}

		this.session = {
			kind: "pending",
			keyframeRefs: anySelected ? this.config.selectedKeyframes : keyframes,
			startMouseX: event.clientX,
			originalElement: this.config.element,
		};
		this.activate();
		this.notify();
	}

	onKeyframeClick({
		event,
		keyframes,
		orderedKeyframes,
		indicatorTime,
	}: {
		event: ReactMouseEvent;
		keyframes: SelectedKeyframeRef[];
		orderedKeyframes: SelectedKeyframeRef[];
		indicatorTime: MediaTime;
	}): void {
		event.stopPropagation();

		const wasDrag =
			this.mouseDownX !== null &&
			Math.abs(event.clientX - this.mouseDownX) > TIMELINE_DRAG_THRESHOLD_PX;
		this.mouseDownX = null;

		if (wasDrag) return;

		const { displayedStartTime, getFps, getTotalDuration, seek } = this.config;
		const fps = getFps();
		const absoluteIndicatorTime = addMediaTime({
			a: displayedStartTime,
			b: indicatorTime,
		});
		const seekTime =
			fps != null &&
			!keyframes.some((keyframe) => keyframe.propertyPath === RETIME_SPEED_PATH)
				? snapSeekMediaTime({
						time: absoluteIndicatorTime,
						duration: getTotalDuration(),
						fps,
					})
				: absoluteIndicatorTime;
		seek({ time: seekTime });

		if (event.shiftKey) {
			this.config.selectKeyframeRange({
				orderedKeyframes,
				targetKeyframes: keyframes,
				isAdditive: event.metaKey || event.ctrlKey,
			});
			return;
		}

		this.config.toggleKeyframeSelection({
			keyframes,
			isMultiKey: event.metaKey || event.ctrlKey,
		});
	}

	getVisualOffsetPx({
		indicatorTime,
		indicatorOffsetPx,
		isBeingDragged,
		displayedStartTime,
		elementLeft,
	}: {
		indicatorTime: MediaTime;
		indicatorOffsetPx: number;
		isBeingDragged: boolean;
		displayedStartTime: MediaTime;
		elementLeft: number;
	}): number {
		if (!isBeingDragged || this.session.kind !== "active")
			return indicatorOffsetPx;
		const deltaTime = mediaTime({ ticks: this.session.deltaTicks });
		const clampedTime = clampMediaTime({
			time: addMediaTime({ a: indicatorTime, b: deltaTime }),
			min: ZERO_MEDIA_TIME,
			max: this.config.element.duration,
		});
		return (
			timelineTimeToSnappedPixels({
				time: addMediaTime({ a: displayedStartTime, b: clampedTime }),
				zoomLevel: this.config.zoomLevel,
			}) - elementLeft
		);
	}

	private activate(): void {
		document.addEventListener("mousemove", this.handleMouseMove);
		document.addEventListener("mouseup", this.handleMouseUp);
	}

	private deactivate(): void {
		document.removeEventListener("mousemove", this.handleMouseMove);
		document.removeEventListener("mouseup", this.handleMouseUp);
	}

	private notify(): void {
		for (const fn of this.subscribers) fn();
	}

	private finishSession(): void {
		this.session = { kind: "idle" };
		this.deactivate();
		this.notify();
	}

	private async commitDrag({
		keyframeRefs,
		deltaTicks,
	}: {
		keyframeRefs: SelectedKeyframeRef[];
		deltaTicks: number;
	}): Promise<void> {
		const element =
			this.session.kind === "idle"
				? this.config.element
				: this.session.originalElement;
		const groups = new Map<
			string,
			{
				trackId: string;
				elementId: string;
				propertyPath: string;
				moves: { keyframeId: string; time: MediaTime }[];
			}
		>();
		const speedMoves: { keyframeId: string; time: MediaTime }[] = [];
		for (const ref of keyframeRefs) {
			const keyframe = getKeyframeById({
				element,
				propertyPath: ref.propertyPath,
				keyframeId: ref.keyframeId,
			});
			if (!keyframe) continue;
			const time = addMediaTime({
				a: keyframe.time,
				b: mediaTime({ ticks: deltaTicks }),
			});
			if (ref.propertyPath === RETIME_SPEED_PATH) {
				if (isRetimableElement(element) && element.retime?.mode === "curve")
					speedMoves.push({ keyframeId: ref.keyframeId, time });
				continue;
			}
			const key = `${ref.trackId}\u0000${ref.elementId}\u0000${ref.propertyPath}`;
			const group = groups.get(key) ?? {
				trackId: ref.trackId,
				elementId: ref.elementId,
				propertyPath: ref.propertyPath,
				moves: [],
			};
			group.moves.push({ keyframeId: ref.keyframeId, time });
			groups.set(key, group);
		}
		const edits: AnimationIntent[] = [...groups.values()].map((group) => ({
			kind: "animation",
			action: "move-keys",
			...group,
		}));
		const speedRef = keyframeRefs.find(
			(ref) => ref.propertyPath === RETIME_SPEED_PATH,
		);
		if (
			speedMoves.length &&
			speedRef &&
			isRetimableElement(element) &&
			element.retime?.mode === "curve"
		) {
			const movesById = new Map(
				speedMoves.map((move) => [move.keyframeId, move]),
			);
			const moves = element.retime.points.flatMap((point) => {
				const move = movesById.get(point.id);
				return move ? [move] : [];
			});
			edits.push({
				kind: "retime",
				action: "move-points",
				trackId: speedRef.trackId,
				elementId: element.id,
				moves,
			});
		}
		if (edits.length) await this.config.editAnimationIntents({ edits });
	}

	private handleMouseMove({ clientX }: MouseEvent): void {
		if (this.session.kind === "pending") {
			const deltaX = Math.abs(clientX - this.session.startMouseX);
			if (deltaX <= TIMELINE_DRAG_THRESHOLD_PX) return;

			this.session = {
				kind: "active",
				keyframeRefs: this.session.keyframeRefs,
				startMouseX: this.session.startMouseX,
				originalElement: this.session.originalElement,
				deltaTicks: 0,
			};
			this.notify();
			return;
		}

		if (this.session.kind !== "active") return;

		const fps = this.config.getFps();
		if (!fps) return;

		const pixelsPerSecond =
			BASE_TIMELINE_PIXELS_PER_SECOND * this.config.zoomLevel;
		const rawDeltaTicks = Math.round(
			((clientX - this.session.startMouseX) / pixelsPerSecond) *
				TICKS_PER_SECOND,
		);
		this.session.deltaTicks = roundFrameTicks({ ticks: rawDeltaTicks, fps });
		this.notify();
	}

	private handleMouseUp = async (): Promise<void> => {
		if (this.session.kind === "pending") {
			this.finishSession();
			return;
		}

		if (this.session.kind !== "active") return;

		const { keyframeRefs, deltaTicks } = this.session;
		const draggingRefs = keyframeRefs;

		try {
			if (draggingRefs.length > 0 && deltaTicks !== 0) {
				await this.commitDrag({ keyframeRefs: draggingRefs, deltaTicks });
			}
		} catch (error) {
			console.error("Failed to commit keyframe drag:", error);
		} finally {
			this.finishSession();
		}
	};
}
