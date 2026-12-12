import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import { getChannelValueAtTime } from "@/lib/animation/interpolation";
import {
	evaluateMovement,
	evaluateDiscreteMovement,
} from "@/lib/movement/evaluator";
import type { ScalarAnimationChannel } from "@/lib/animation/types";
import type { MovementRange } from "@rimecut/api";
import { mediaTime } from "@/lib/wasm";

type RichClip = {
	id: string;
	animations: { opacity: ScalarAnimationChannel };
	movements: MovementRange[];
	[key: string]: unknown;
};
type SplitResult =
	| {
			status: "applied";
			scenePayload: { tracks: { main: { elements: RichClip[] } } };
	  }
	| { status: "rejected"; detail: string };
function richFixture() {
	const channel: ScalarAnimationChannel = {
		extrapolation: { before: "hold", after: "hold" },
		keys: [
			{
				id: "first",
				time: mediaTime({ ticks: 0 }),
				value: 0,
				segmentToNext: "bezier",
				tangentMode: "broken",
				rightHandle: { dt: mediaTime({ ticks: 80_000 }), dv: 0.1 },
			},
			{
				id: "last",
				time: mediaTime({ ticks: 240_000 }),
				value: 1,
				segmentToNext: "linear",
				tangentMode: "broken",
				leftHandle: { dt: mediaTime({ ticks: -80_000 }), dv: -0.1 },
			},
		],
	};
	const movement: MovementRange = {
		id: "pan",
		presetId: "pan",
		label: "Pan",
		startTime: 0,
		duration: 240_000,
		curveStart: 0,
		curveEnd: 1,
		channels: {
			"panorama.pan": [
				{ time: 0, value: 0 },
				{ time: 1, value: 100 },
			],
		},
		params: {},
	};
	const clip = {
		id: "clip",
		type: "video",
		name: "Clip",
		mediaId: "m",
		params: {},
		startTime: 0,
		duration: 240_000,
		trimStart: 0,
		trimEnd: 0,
		sourceDuration: 240_000,
		animations: { opacity: channel },
		movements: [movement],
		extension: { keep: [1, 2] },
	};
	return {
		channel,
		movement,
		document: {
			scenes: [
				{
					sceneId: "scene",
					payload: {
						scenePayload: {
							id: "scene",
							tracks: {
								main: { id: "main", type: "video", elements: [clip] },
								overlay: [],
								audio: [],
							},
						},
					},
				},
			],
		},
	};
}

test("real Rust WASM split preserves sampled animation and movement values on both halves", () => {
	const { document, channel, movement } = richFixture();
	const command = {
		kind: "timeline.split",
		commandId: "rich-split",
		expectedRevision: 0,
		sceneId: "scene",
		payload: {
			payloadVersion: 1,
			elementId: "clip",
			sourceTrackId: "main",
			splitAtTime: 120_000,
			rightElementId: "right",
			retainSide: "both",
		},
	};
	const result = JSON.parse(
		executeTimelineEditJson(JSON.stringify(document), JSON.stringify(command)),
	) as SplitResult;
	if (result.status !== "applied") throw new Error(result.detail);
	const [left, right] = result.scenePayload.tracks.main.elements;
	expect([left.id, right.id]).toEqual(["clip", "right"]);
	for (const time of [0, 30_000, 60_000, 90_000, 120_000]) {
		const originalLeft = getChannelValueAtTime({
			channel,
			time,
			fallbackValue: 0,
		});
		const actualLeft = getChannelValueAtTime({
			channel: left.animations.opacity,
			time,
			fallbackValue: 0,
		});
		expect(Math.abs(originalLeft - actualLeft)).toBeLessThan(0.0001);
		const originalRight = getChannelValueAtTime({
			channel,
			time: time + 120_000,
			fallbackValue: 0,
		});
		const actualRight = getChannelValueAtTime({
			channel: right.animations.opacity,
			time,
			fallbackValue: 0,
		});
		expect(Math.abs(originalRight - actualRight)).toBeLessThan(0.0001);
		const originalPan = evaluateMovement({
			movements: [movement],
			propertyPath: "panorama.pan",
			localTime: time + 120_000,
		})!;
		const actualPan = evaluateMovement({
			movements: right.movements,
			propertyPath: "panorama.pan",
			localTime: time,
		})!;
		expect(Math.abs(originalPan - actualPan)).toBeLessThan(0.0001);
	}
	expect(left.extension).toEqual({ keep: [1, 2] });
	expect(right.extension).toEqual({ keep: [1, 2] });
	const replay = executeTimelineEditJson(
		JSON.stringify(document),
		JSON.stringify(command),
	);
	expect(JSON.parse(replay)).toEqual(result);
});

test("real Rust split preserves future channel and param holds and composite boundary identities", () => {
	const { document, channel } = richFixture();
	const clip = document.scenes[0].payload.scenePayload.tracks.main.elements[0];
	Object.assign(clip.animations, {
		color: { r: structuredClone(channel), g: structuredClone(channel) },
		volume: structuredClone(channel),
	});
	const future: MovementRange = {
		id: "future",
		presetId: "future",
		label: "Tilt",
		startTime: 180_000,
		duration: 60_000,
		curveStart: 0,
		curveEnd: 1,
		channels: {
			"panorama.tilt": [
				{ time: 0, value: 40 },
				{ time: 1, value: 80 },
			],
		},
		params: { "panorama.mode": "future-value" },
	};
	clip.movements = [{ ...clip.movements[0], duration: 60_000 }, future];
	const command = {
		kind: "timeline.split",
		commandId: "future-split",
		sceneId: "scene",
		payload: {
			payloadVersion: 1,
			elementId: "clip",
			splitAtTime: 120_000,
			rightElementId: "right",
			retainSide: "both",
		},
	};
	const result = JSON.parse(
		executeTimelineEditJson(JSON.stringify(document), JSON.stringify(command)),
	) as SplitResult;
	if (result.status !== "applied") throw new Error(result.detail);
	const [left, right] = result.scenePayload.tracks.main.elements;
	for (const time of [0, 30_000, 60_000, 90_000, 120_000]) {
		for (const [part, offset] of [
			[left, 0],
			[right, 120_000],
		] as const) {
			const expected = evaluateMovement({
				movements: clip.movements,
				propertyPath: "panorama.tilt",
				localTime: time + offset,
			});
			expect(
				evaluateMovement({
					movements: part.movements,
					propertyPath: "panorama.tilt",
					localTime: time,
				}),
			).toBeCloseTo(expected!, 6);
			expect(
				evaluateDiscreteMovement({
					movements: part.movements,
					propertyPath: "panorama.mode",
					localTime: time,
				}),
			).toBe(
				evaluateDiscreteMovement({
					movements: clip.movements,
					propertyPath: "panorama.mode",
					localTime: time + offset,
				}),
			);
		}
	}
	const leftColor = left.animations as unknown as {
		color: { r: ScalarAnimationChannel; g: ScalarAnimationChannel };
		volume: ScalarAnimationChannel;
	};
	const rightColor = right.animations as unknown as {
		color: { r: ScalarAnimationChannel; g: ScalarAnimationChannel };
		volume: ScalarAnimationChannel;
	};
	expect(leftColor.color.r.keys.at(-1)?.id).toBe(
		leftColor.color.g.keys.at(-1)?.id,
	);
	expect(rightColor.color.r.keys[0]?.id).toBe(rightColor.color.g.keys[0]?.id);
	expect(leftColor.color.r.keys.at(-1)?.id).not.toBe(
		leftColor.volume.keys.at(-1)?.id,
	);
});
