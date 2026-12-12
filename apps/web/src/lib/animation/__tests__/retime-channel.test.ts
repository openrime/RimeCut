import { describe, expect, test } from "bun:test";
import { getElementKeyframes } from "@/lib/animation/keyframe-query";
import {
	getRetimeSourceChannel,
	upsertRetimeKeyframe,
	removeRetimeKeyframe,
	patchRetimeKeyframe,
} from "@/lib/animation/retime-channel";
import { applyElementUpdate } from "@/lib/timeline/update-pipeline";
import type { VideoElement, SceneTracks } from "@/lib/timeline";
import { mediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";

const ticks = (value: number) => mediaTime({ ticks: value });
const video = (): VideoElement => ({
	id: "v",
	type: "video",
	name: "Video",
	mediaId: "m",
	params: {},
	startTime: ZERO_MEDIA_TIME,
	duration: ticks(100),
	trimStart: ticks(20),
	trimEnd: ticks(30),
	sourceDuration: ticks(150),
});
const tracks = (element: VideoElement): SceneTracks => ({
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
});

describe("source-anchored speed channel", () => {
	test("first toggle keeps authored curve and supports a second point", () => {
		const element = video();
		const first = upsertRetimeKeyframe({
			element,
			time: ticks(25),
			value: 1,
			keyframeId: "first",
		});
		expect(first?.mode).toBe("curve");
		const second = upsertRetimeKeyframe({
			element: { ...element, retime: first },
			time: ticks(75),
			value: 2,
			keyframeId: "second",
		});
		expect(second?.mode === "curve" && second.points.map((p) => p.id)).toEqual([
			"first",
			"second",
		]);
		expect(element.animations).toBeUndefined();
	});
	test("projects only visible points and keeps graph handles in source ticks", () => {
		const element = video();
		element.retime = {
			mode: "curve",
			points: [0, 40, 140].map((s, i) => ({
				id: String(i),
				sourceTime: ticks(s),
				rate: 2,
				segmentToNext: "linear",
				tangentMode: "auto",
			})),
		};
		expect(getElementKeyframes({ element })).toEqual([
			{
				propertyPath: "retime.speed",
				id: "1",
				time: ticks(10),
				value: 2,
				interpolation: "linear",
			},
		]);
		expect(getRetimeSourceChannel({ element })?.keys[1].time).toBe(ticks(40));
	});
	test("duration shrink retains hidden points and source endpoints", () => {
		const element = video();
		const retime = upsertRetimeKeyframe({
			element,
			time: ticks(50),
			value: 2,
			keyframeId: "speed",
		});
		const result = applyElementUpdate({
			element,
			patch: { retime },
			context: { tracks: tracks(element), trackId: "main" },
		}) as VideoElement;
		expect(result.duration).toBe(ticks(50));
		expect(result.trimStart).toBe(element.trimStart);
		expect(result.trimEnd).toBe(element.trimEnd);
		expect(result.retime?.mode).toBe("curve");
		expect(getElementKeyframes({ element: result })[0].id).toBe("speed");
	});
	test("deleting last point explicitly returns to its constant rate", () => {
		const element = video();
		element.retime = upsertRetimeKeyframe({
			element,
			time: ticks(50),
			value: 2,
			keyframeId: "speed",
		});
		expect(removeRetimeKeyframe({ element, keyframeId: "speed" })).toEqual({
			rate: 2,
		});
	});
	test("curve patch changes source handles without writing animations", () => {
		const element = video();
		element.retime = upsertRetimeKeyframe({
			element,
			time: ticks(20),
			value: 1,
			keyframeId: "a",
		});
		element.retime = upsertRetimeKeyframe({
			element,
			time: ticks(80),
			value: 2,
			keyframeId: "b",
		});
		const next = patchRetimeKeyframe({
			element,
			keyframeId: "a",
			patch: {
				segmentToNext: "bezier",
				rightHandle: { dt: ticks(20), dv: 0.4 },
			},
		});
		expect(next?.mode === "curve" && next.points[0].rightHandle?.dt).toBe(
			ticks(20),
		);
		expect(element.animations).toBeUndefined();
	});
	test("moving onto a source point deterministically retains edited ID", () => {
		const element = video();
		element.retime = upsertRetimeKeyframe({
			element,
			time: ticks(20),
			value: 1,
			keyframeId: "a",
		});
		element.retime = upsertRetimeKeyframe({
			element,
			time: ticks(80),
			value: 2,
			keyframeId: "b",
		});
		const next = upsertRetimeKeyframe({
			element,
			sourceTime: ticks(40),
			time: ticks(20),
			value: 3,
			keyframeId: "b",
		});
		expect(next?.mode === "curve" && next.points.map((p) => p.id)).toEqual([
			"b",
		]);
	});
});

test("element-aware speed projection leaves ordinary animation keys unchanged", () => {
	const element = video();
	element.animations = {
		opacity: {
			keys: [
				{
					id: "opacity",
					time: ticks(10),
					value: 0.5,
					segmentToNext: "linear",
					tangentMode: "auto",
				},
			],
		},
	};
	const before = getElementKeyframes({ animations: element.animations });
	element.retime = upsertRetimeKeyframe({
		element,
		time: ticks(20),
		value: 2,
		keyframeId: "speed",
	});
	expect(
		getElementKeyframes({ element }).filter(
			(key) => key.propertyPath !== "retime.speed",
		),
	).toEqual(before);
});

test("trimming hides speed points without deleting them and expansion restores them", () => {
	const element = video();
	element.retime = {
		mode: "curve",
		points: [
			{
				id: "early",
				sourceTime: ticks(30),
				rate: 1,
				segmentToNext: "linear",
				tangentMode: "auto",
			},
			{
				id: "late",
				sourceTime: ticks(100),
				rate: 1,
				segmentToNext: "linear",
				tangentMode: "auto",
			},
		],
	};
	const trimmed = applyElementUpdate({
		element,
		patch: { trimStart: ticks(50), duration: ticks(70) },
		context: { tracks: tracks(element), trackId: "main" },
	}) as VideoElement;
	expect(
		getElementKeyframes({ element: trimmed }).map((key) => key.id),
	).toEqual(["late"]);
	expect(trimmed.retime).toEqual(element.retime);
	const expanded = applyElementUpdate({
		element: trimmed,
		patch: { trimStart: element.trimStart, duration: element.duration },
		context: { tracks: tracks(trimmed), trackId: "main" },
	});
	expect(
		getElementKeyframes({ element: expanded }).map((key) => key.id),
	).toEqual(["early", "late"]);
});

test("malformed speed edits are rejected before changing the element", () => {
	const element = video();
	element.retime = upsertRetimeKeyframe({
		element,
		time: ticks(20),
		value: 1,
		keyframeId: "speed",
	});
	const before = element.retime;
	expect(() =>
		upsertRetimeKeyframe({ element, time: ticks(20), value: Number.NaN }),
	).toThrow();
	expect(() =>
		patchRetimeKeyframe({
			element,
			keyframeId: "speed",
			patch: { rightHandle: { dt: ticks(-5), dv: 0.2 } },
		}),
	).toThrow();
	expect(element.retime).toBe(before);
});

test("editing rate at a rounded diamond time preserves its exact source tick", () => {
	const element = video();
	element.retime = {
		mode: "curve",
		points: [
			{
				id: "speed",
				sourceTime: ticks(43),
				rate: 5,
				segmentToNext: "linear",
				tangentMode: "auto",
			},
		],
	};
	const diamond = getElementKeyframes({ element })[0];
	expect(diamond.time).toBe(ticks(5));
	const edited = upsertRetimeKeyframe({
		element,
		time: diamond.time,
		value: 3,
		keyframeId: diamond.id,
	});
	expect(edited?.mode === "curve" && edited.points[0].sourceTime).toBe(
		ticks(43),
	);
});
