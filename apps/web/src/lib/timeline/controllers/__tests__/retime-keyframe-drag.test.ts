import { expect, test } from "bun:test";
import type { MouseEvent as ReactMouseEvent } from "react";
import { executeTimelineEditJson } from "rimecut-wasm";
import { buildAnimationDescriptor } from "@/lib/headless/animation-intents";
import {
	KeyframeDragController,
	type KeyframeDragConfig,
} from "../keyframe-drag-controller";
import { BASE_TIMELINE_PIXELS_PER_SECOND } from "@/lib/timeline/scale";
import type { SceneTracks, VideoElement } from "@/lib/timeline";
import { mediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";
import { getKeyframeById } from "@/lib/animation/keyframe-query";

test("existing drag controller freezes mapping for all selected speed points and cancel commits nothing", async () => {
	const original: VideoElement = {
		id: "v",
		type: "video",
		name: "Video",
		mediaId: "asset",
		params: {},
		startTime: ZERO_MEDIA_TIME,
		duration: mediaTime({ ticks: 180000 }),
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		sourceDuration: mediaTime({ ticks: 240000 }),
		retime: {
			mode: "curve",
			points: [
				{
					id: "a",
					sourceTime: ZERO_MEDIA_TIME,
					rate: 1,
					segmentToNext: "step",
					tangentMode: "auto",
				},
				{
					id: "b",
					sourceTime: mediaTime({ ticks: 120000 }),
					rate: 2,
					segmentToNext: "step",
					tangentMode: "auto",
				},
			],
		},
	};
	const selected = ["a", "b"].map((keyframeId) => ({
		trackId: "main",
		elementId: "v",
		propertyPath: "retime.speed",
		keyframeId,
	}));
	let current: SceneTracks = {
		overlay: [],
		audio: [],
		main: {
			id: "main",
			type: "video",
			name: "Main",
			muted: false,
			hidden: false,
			elements: [original],
		},
	};
	let commits = 0;
	const listeners = new Map<
		string,
		(event: MouseEvent) => void | Promise<void>
	>();
	const previousDocument = globalThis.document;
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			addEventListener: (
				name: string,
				fn: (event: MouseEvent) => void | Promise<void>,
			) => listeners.set(name, fn),
			removeEventListener: (name: string) => listeners.delete(name),
		},
	});
	const config: KeyframeDragConfig = {
		element: original,
		displayedStartTime: ZERO_MEDIA_TIME,
		selectedKeyframes: selected,
		zoomLevel: 1,
		getFps: () => ({ numerator: 30, denominator: 1 }),
		isKeyframeSelected: () => true,
		setKeyframeSelection: () => {},
		toggleKeyframeSelection: () => {},
		selectKeyframeRange: () => {},
		editAnimationIntents: async ({ edits }) => {
			const operations = edits.map((intent) => {
				if (intent.kind === "retime") {
					if (intent.action !== "move-points")
						throw new Error("Unexpected speed drag action");
					return {
						kind: "timeline.edit-retime",
						payload: {
							payloadVersion: 1,
							sourceTrackId: intent.trackId,
							elementId: intent.elementId,
							action: intent.action,
							moves: intent.moves,
						},
					};
				}
				if (intent.action !== "move-keys")
					throw new Error("Unexpected ordinary drag action");
				const element = current.main.elements.find(
					({ id }) => id === intent.elementId,
				);
				if (!element) throw new Error("Drag target missing");
				return {
					kind: "timeline.edit-animation",
					payload: {
						payloadVersion: 1,
						sourceTrackId: intent.trackId,
						elementId: intent.elementId,
						action: intent.action,
						propertyPath: intent.propertyPath,
						moves: intent.moves,
						descriptor: buildAnimationDescriptor({
							element,
							propertyPath: intent.propertyPath,
						}),
					},
				};
			});
			const outcome = JSON.parse(
				executeTimelineEditJson(
					JSON.stringify({
						timeline: { durationMicroseconds: 0 },
						scenes: [
							{ sceneId: "scene", payload: { id: "scene", tracks: current } },
						],
					}),
					JSON.stringify({
						kind: "timeline.batch",
						commandId: `drag-${commits}`,
						expectedRevision: commits,
						sceneId: "scene",
						payload: { payloadVersion: 1, operations },
					}),
				),
			);
			if (outcome.status !== "applied")
				throw new Error(JSON.stringify(outcome));
			current = outcome.scenePayload.tracks;
			commits++;
		},
		seek: () => {},
		getTotalDuration: () => original.duration,
	};
	const controller = new KeyframeDragController({
		configRef: { current: config },
	});
	const down = {
		clientX: 0,
		preventDefault() {},
		stopPropagation() {},
		shiftKey: false,
		metaKey: false,
		ctrlKey: false,
	} as ReactMouseEvent;
	try {
		controller.onKeyframeMouseDown({ event: down, keyframes: selected });
		listeners.get("mousemove")?.({ clientX: 100 } as MouseEvent);
		controller.cancel();
		expect(commits).toBe(0);
		controller.onKeyframeMouseDown({ event: down, keyframes: selected });
		listeners.get("mousemove")?.({ clientX: 100 } as MouseEvent);
		listeners.get("mousemove")?.({
			clientX: BASE_TIMELINE_PIXELS_PER_SECOND / 2,
		} as MouseEvent);
		await listeners.get("mouseup")?.({} as MouseEvent);
		expect(commits).toBe(1);
		const result = current.main.elements[0] as VideoElement;
		expect(
			result.retime?.mode === "curve" &&
				result.retime.points.map((point) => point.id),
		).toEqual(["a", "b"]);
		expect(
			result.retime?.mode === "curve" &&
				result.retime.points.map((point) => point.sourceTime),
		).toEqual([mediaTime({ ticks: 60000 }), mediaTime({ ticks: 240000 })]);
		expect(result.duration).toBe(mediaTime({ ticks: 240000 }));
		let sought = ZERO_MEDIA_TIME;
		config.seek = ({ time }) => {
			sought = time;
		};
		controller.onKeyframeClick({
			event: down,
			keyframes: [selected[1]],
			orderedKeyframes: selected,
			indicatorTime: mediaTime({ ticks: 71589 }),
		});
		expect(sought).toBe(mediaTime({ ticks: 71589 }));
		const mixed: VideoElement = {
			...original,
			animations: {
				opacity: {
					keys: [
						{
							id: "opacity",
							time: mediaTime({ ticks: 170000 }),
							value: 0.5,
							segmentToNext: "linear",
							tangentMode: "auto",
						},
					],
				},
			},
		};
		current = { ...current, main: { ...current.main, elements: [mixed] } };
		config.element = mixed;
		config.selectedKeyframes = [
			selected[1],
			{
				trackId: "main",
				elementId: "v",
				propertyPath: "opacity",
				keyframeId: "opacity",
			},
		];
		controller.onKeyframeMouseDown({
			event: down,
			keyframes: config.selectedKeyframes,
		});
		listeners.get("mousemove")?.({ clientX: -100 } as MouseEvent);
		listeners.get("mousemove")?.({
			clientX: -BASE_TIMELINE_PIXELS_PER_SECOND / 2,
		} as MouseEvent);
		await listeners.get("mouseup")?.({} as MouseEvent);
		const moved = current.main.elements[0];
		expect(
			getKeyframeById({
				element: moved,
				propertyPath: "opacity",
				keyframeId: "opacity",
			})?.time,
		).toBe(mediaTime({ ticks: 110000 }));
		expect(moved.duration).toBe(mediaTime({ ticks: 150000 }));
	} finally {
		controller.destroy();
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: previousDocument,
		});
	}
});
