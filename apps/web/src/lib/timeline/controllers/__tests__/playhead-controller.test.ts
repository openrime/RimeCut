import { expect, test } from "bun:test";
import type { MouseEvent as ReactMouseEvent } from "react";
import { getKeyframeAtTime } from "@/lib/animation";
import {
	KeyframeDragController,
	type KeyframeDragConfig,
} from "../keyframe-drag-controller";
import {
	PlayheadController,
	type PlayheadConfig,
} from "../playhead-controller";
import { BASE_TIMELINE_PIXELS_PER_SECOND } from "@/lib/timeline/scale";
import type { SceneTracks, VideoElement } from "@/lib/timeline";
import {
	mediaTime,
	TICKS_PER_SECOND,
	ZERO_MEDIA_TIME,
	type MediaTime,
} from "@/lib/wasm";

const FPS_30 = { numerator: 30, denominator: 1 } as const;

function makeWindowListeners() {
	const listeners = new Map<string, (event: MouseEvent) => void>();
	const previousWindow = globalThis.window;
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			addEventListener: (name: string, fn: (event: MouseEvent) => void) =>
				listeners.set(name, fn),
			removeEventListener: (name: string) => listeners.delete(name),
		},
	});
	return {
		listeners,
		restore() {
			Object.defineProperty(globalThis, "window", {
				configurable: true,
				value: previousWindow,
			});
		},
	};
}

function createRulerEl(): HTMLDivElement {
	return {
		getBoundingClientRect: () => ({ left: 0 }) as DOMRect,
	} as HTMLDivElement;
}

function timeToClientX(timeTicks: number, zoomLevel: number): number {
	return (
		(timeTicks / TICKS_PER_SECOND) * BASE_TIMELINE_PIXELS_PER_SECOND * zoomLevel
	);
}

function makeVideoTrackWithKeyframes(
	keyframeTimes: number[],
	options?: { startTime?: number; duration?: number },
): { tracks: SceneTracks; element: VideoElement } {
	const startTime = mediaTime({ ticks: options?.startTime ?? 0 });
	const duration = mediaTime({ ticks: options?.duration ?? 600_000 });
	const element: VideoElement = {
		id: "clip-1",
		type: "video",
		name: "Clip",
		mediaId: "media-1",
		params: { opacity: 1 },
		startTime,
		duration,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		animations: {
			opacity: {
				keys: keyframeTimes.map((ticks, index) => ({
					id: `kf-${index}`,
					time: mediaTime({ ticks }),
					value: 0.5 + index * 0.1,
					segmentToNext: "linear",
					tangentMode: "flat",
				})),
			},
		},
	};
	const tracks: SceneTracks = {
		overlay: [],
		audio: [],
		main: {
			id: "main",
			type: "video",
			name: "Main",
			muted: false,
			hidden: false,
			elements: [element],
		},
	};
	return { tracks, element };
}

test("PlayheadController snaps directly to sub-frame keyframes at high zoom instead of jumping to adjacent frames", () => {
	// At 30 fps, frame 17 = 308_000 ticks, frame 18 = 312_000 ticks (4_000 ticks/frame).
	// At zoomLevel = 18, 1 frame = 30 px (> 2× the 10 px snap threshold), so rounding to
	// frameTime first placed both 17f and 18f 15 px away from a mid-frame keyframe.
	const zoomLevel = 18;
	const firstSubFrame = 309_500; // ~17.375f
	const secondSubFrame = 311_200; // ~17.8f
	const { tracks, element } = makeVideoTrackWithKeyframes([
		firstSubFrame,
		secondSubFrame,
	]);
	const win = makeWindowListeners();
	const sought: MediaTime[] = [];
	let snappingEnabled = true;
	let shiftHeld = false;

	const config: PlayheadConfig = {
		zoomLevel,
		duration: element.duration,
		getActiveProjectFps: () => FPS_30,
		isSnappingEnabled: () => snappingEnabled,
		isShiftHeld: () => shiftHeld,
		getIsPlaying: () => false,
		getRulerEl: () => createRulerEl(),
		getRulerScrollEl: () => null,
		getTracksScrollEl: () => null,
		getPlayheadEl: () => null,
		getSceneTracks: () => tracks,
		getSceneBookmarks: () => [],
		seek: (time) => sought.push(time),
		setScrubbing: () => {},
		setTimelineViewState: () => {},
	};

	const controller = new PlayheadController({
		configRef: { current: config },
	});
	try {
		const downEvent = {
			clientX: timeToClientX(firstSubFrame, zoomLevel),
			preventDefault() {},
			stopPropagation() {},
		} as ReactMouseEvent;
		controller.onPlayheadMouseDown(downEvent);
		expect(sought.at(-1)).toBe(mediaTime({ ticks: firstSubFrame }));
		expect(
			getKeyframeAtTime({
				animations: element.animations,
				propertyPath: "opacity",
				time: sought.at(-1) as number,
			})?.id,
		).toBe("kf-0");

		// Dragging over the second nearby sub-frame keyframe snaps onto it cleanly.
		win.listeners.get("mousemove")?.({
			clientX: timeToClientX(secondSubFrame, zoomLevel),
		} as MouseEvent);
		expect(sought.at(-1)).toBe(mediaTime({ ticks: secondSubFrame }));
		expect(
			getKeyframeAtTime({
				animations: element.animations,
				propertyPath: "opacity",
				time: sought.at(-1) as number,
			})?.id,
		).toBe("kf-1");

		// Outside snap threshold falls back to nearest project frame (frame 20 = 320_000).
		win.listeners.get("mousemove")?.({
			clientX: timeToClientX(320_200, zoomLevel),
		} as MouseEvent);
		expect(sought.at(-1)).toBe(mediaTime({ ticks: 320_000 }));

		// Disabling toolbar snapping falls back to frame snapping even right over a keyframe.
		snappingEnabled = false;
		win.listeners.get("mousemove")?.({
			clientX: timeToClientX(firstSubFrame, zoomLevel),
		} as MouseEvent);
		expect(sought.at(-1)).toBe(mediaTime({ ticks: 308_000 }));

		// Re-enabling snapping and holding Shift also suppresses keyframe snapping.
		snappingEnabled = true;
		shiftHeld = true;
		win.listeners.get("mousemove")?.({
			clientX: timeToClientX(firstSubFrame, zoomLevel),
		} as MouseEvent);
		expect(sought.at(-1)).toBe(mediaTime({ ticks: 308_000 }));

		win.listeners.get("mouseup")?.({
			clientX: timeToClientX(firstSubFrame, zoomLevel),
		} as MouseEvent);
	} finally {
		controller.destroy();
		win.restore();
	}
});

test("PlayheadController snaps ruler drag to sub-frame keyframes and ignores out-of-range keyframes", () => {
	const zoomLevel = 18;
	const inRangeKey = 122_000; // halfway between 30f (120_000) and 31f (124_000)
	const outOfRangeKey = 450_000; // past element.duration (300_000)
	const { tracks } = makeVideoTrackWithKeyframes([inRangeKey, outOfRangeKey], {
		duration: 300_000,
	});
	const win = makeWindowListeners();
	const sought: MediaTime[] = [];

	const config: PlayheadConfig = {
		zoomLevel,
		duration: mediaTime({ ticks: 600_000 }),
		getActiveProjectFps: () => FPS_30,
		isSnappingEnabled: () => true,
		isShiftHeld: () => false,
		getIsPlaying: () => false,
		getRulerEl: () => createRulerEl(),
		getRulerScrollEl: () => null,
		getTracksScrollEl: () => null,
		getPlayheadEl: () => null,
		getSceneTracks: () => tracks,
		getSceneBookmarks: () => [],
		seek: (time) => sought.push(time),
		setScrubbing: () => {},
		setTimelineViewState: () => {},
	};

	const controller = new PlayheadController({
		configRef: { current: config },
	});
	try {
		controller.onRulerMouseDown({
			button: 0,
			target: null,
			clientX: timeToClientX(inRangeKey, zoomLevel),
			preventDefault() {},
		} as unknown as ReactMouseEvent);
		// Initial ruler click does not snap to keyframes.
		expect(sought.at(-1)).toBe(mediaTime({ ticks: 124_000 }));

		// Dragging on the ruler snaps directly onto the in-range sub-frame keyframe.
		win.listeners.get("mousemove")?.({
			clientX: timeToClientX(inRangeKey, zoomLevel),
		} as MouseEvent);
		expect(sought.at(-1)).toBe(mediaTime({ ticks: inRangeKey }));

		// Keyframes beyond element.duration do not create ghost snap points.
		win.listeners.get("mousemove")?.({
			clientX: timeToClientX(outOfRangeKey, zoomLevel),
		} as MouseEvent);
		expect(sought.at(-1)).toBe(mediaTime({ ticks: 452_000 }));

		win.listeners.get("mouseup")?.({
			clientX: timeToClientX(outOfRangeKey, zoomLevel),
		} as MouseEvent);
	} finally {
		controller.destroy();
		win.restore();
	}
});

test("KeyframeDragController.onKeyframeClick seeks to the exact sub-frame tick for ordinary keyframes", () => {
	const win = makeWindowListeners();
	const originalDocument = globalThis.document;
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		writable: true,
		value: {
			addEventListener() {},
			removeEventListener() {},
		},
	});
	const subFrameLocalTime = mediaTime({ ticks: 808_712 });
	const elementStartTime = mediaTime({ ticks: 120_000 });
	const { element } = makeVideoTrackWithKeyframes([subFrameLocalTime], {
		startTime: elementStartTime,
		duration: 1_200_000,
	});
	let sought: MediaTime = ZERO_MEDIA_TIME;
	const ref = {
		trackId: "main",
		elementId: element.id,
		propertyPath: "opacity",
		keyframeId: "kf-0",
	};
	const config: KeyframeDragConfig = {
		zoomLevel: 3,
		element,
		displayedStartTime: elementStartTime,
		getFps: () => FPS_30,
		selectedKeyframes: [],
		isKeyframeSelected: () => false,
		setKeyframeSelection: () => {},
		toggleKeyframeSelection: () => {},
		selectKeyframeRange: () => {},
		editAnimationIntents: async () => {},
		seek: ({ time }) => {
			sought = time;
		},
		getTotalDuration: () => mediaTime({ ticks: 2_000_000 }),
	};
	const controller = new KeyframeDragController({
		configRef: { current: config },
	});
	try {
		controller.onKeyframeClick({
			event: {
				clientX: 100,
				stopPropagation() {},
				shiftKey: false,
				metaKey: false,
				ctrlKey: false,
			} as ReactMouseEvent,
			keyframes: [ref],
			orderedKeyframes: [ref],
			indicatorTime: subFrameLocalTime,
		});
		// Exact timeline tick = startTime + indicatorTime (928_712), not rounded to 928_000.
		expect(sought).toBe(mediaTime({ ticks: 928_712 }));
		expect(
			getKeyframeAtTime({
				animations: element.animations,
				propertyPath: "opacity",
				time: (sought as number) - (elementStartTime as number),
			})?.id,
		).toBe("kf-0");
	} finally {
		controller.destroy();
		if (originalDocument === undefined) {
			delete (globalThis as { document?: unknown }).document;
		} else {
			Object.defineProperty(globalThis, "document", {
				configurable: true,
				writable: true,
				value: originalDocument,
			});
		}
		win.restore();
	}
});
