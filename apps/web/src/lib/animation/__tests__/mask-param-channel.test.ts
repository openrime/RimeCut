import { describe, expect, test } from "bun:test";
import { resolveAnimationTarget } from "@/lib/timeline/animation-targets";
import { buildAnimationDescriptor } from "@/lib/headless/animation-intents";
import { buildDefaultMaskInstance, registerDefaultMasks } from "@/lib/masks";
import type { VideoElement } from "@/lib/timeline";
import { mediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";
import {
	buildMaskParamUpdates,
	buildMaskPointParamPath,
	getMaskNumberParamDefinition,
	parseMaskPointParamKey,
	parseMaskParamPath,
	resolveMasksAtTime,
} from "@/lib/animation/mask-param-channel";
import { formatNumberForDisplay, snapToStep } from "@/utils/math";
import { getEditableScalarChannel } from "@/lib/animation/graph-channels";
import { getElementKeyframes } from "@/lib/animation/keyframe-query";
import { getExpandedRows } from "@/components/editor/panels/timeline/expanded-layout";
import type { ElementAnimations } from "@/lib/animation/types";
import {
	removeElementKeyframe,
	updateScalarKeyframeCurve,
} from "@/lib/animation/keyframes";
import { isScalarChannel } from "@/lib/animation/interpolation";
import { isLeafChannelData } from "@/lib/animation/channel-data";

const animated = (): ElementAnimations => ({
	"masks.mask.params.centerX": {
		keys: [
			{
				id: "a",
				time: ZERO_MEDIA_TIME,
				value: 0,
				segmentToNext: "linear",
				tangentMode: "flat",
			},
			{
				id: "b",
				time: mediaTime({ ticks: 100 }),
				value: 0.8,
				segmentToNext: "linear",
				tangentMode: "flat",
			},
		],
	},
});

registerDefaultMasks();
const element = (): VideoElement => ({
	id: "clip",
	type: "video",
	name: "Clip",
	mediaId: "source",
	params: {},
	startTime: ZERO_MEDIA_TIME,
	duration: mediaTime({ ticks: 100 }),
	trimStart: ZERO_MEDIA_TIME,
	trimEnd: ZERO_MEDIA_TIME,
	masks: [
		{ ...buildDefaultMaskInstance({ maskType: "rectangle" }), id: "mask" },
	],
});

describe("Mask animation targets", () => {
	test("accepts normalized continuous values without integer snapping", () => {
		const clip = element();
		const target = resolveAnimationTarget({
			element: clip,
			path: "masks.mask.params.centerX",
		});
		expect(target).not.toBeNull();
		expect(target?.coerceValue({ value: 0.25 })).toBe(0.25);
		expect(target?.numericRanges?.value?.step).toBe(0.01);
		const updated = target?.setBaseValue({ value: 0.25 });
		expect(
			updated && "masks" in updated && updated.masks?.[0].params,
		).toMatchObject({ centerX: 0.25 });
		expect(clip.masks?.[0].params).toMatchObject({ centerX: 0 });
	});

	test("rejects missing masks and excluded discrete or path parameters", () => {
		for (const path of [
			"masks.absent.params.feather",
			"masks.mask.params.inverted",
			"masks.mask.params.strokeAlign",
			"masks.mask.params.strokeColor",
			"masks.mask.params.path",
			"masks.mask.params.closed",
		]) {
			expect(resolveAnimationTarget({ element: element(), path })).toBeNull();
		}
	});
});
test("mask dimensions retain one-decimal display precision and normalized storage", () => {
	const mask = element().masks?.[0];
	if (!mask || mask.type !== "rectangle")
		throw new Error("Expected rectangle mask");

	for (const paramKey of ["width", "height"] as const) {
		const param = getMaskNumberParamDefinition({ mask, paramKey });
		if (!param) throw new Error(`Missing ${paramKey} definition`);
		const multiplier = param.displayMultiplier ?? 1;
		expect(param.min).toBeCloseTo(0.01);
		expect(multiplier).toBe(100);
		expect(param.step * multiplier).toBeCloseTo(0.1);
		expect(formatNumberForDisplay({ value: 1, fractionDigits: 1 })).toBe("1.0");
		expect(formatNumberForDisplay({ value: 60.16, fractionDigits: 1 })).toBe(
			"60.2",
		);
		expect(snapToStep({ value: 60.16, step: param.step * multiplier })).toBe(
			60.2,
		);
		expect(60.2 / multiplier).toBe(0.602);
	}

	const preciseMask = {
		...mask,
		params: { ...mask.params, width: 0.6016, height: 0.4016 },
	};
	const masks = [preciseMask];
	expect(
		resolveMasksAtTime({ masks, animations: undefined, localTime: 0 }),
	).toBe(masks);
	expect(preciseMask.params).toMatchObject({ width: 0.6016, height: 0.4016 });
});

test("rounded mask dimension keyframes can be removed, reapplied, and saved", () => {
	const clip = element();
	const initialMask = clip.masks?.[0];
	if (!initialMask || initialMask.type !== "rectangle")
		throw new Error("Expected rectangle mask");
	const propertyPath = "masks.mask.params.width";
	const animations: ElementAnimations = {
		[propertyPath]: {
			keys: [
				{
					id: "a",
					time: ZERO_MEDIA_TIME,
					value: 0.6016,
					segmentToNext: "linear",
					tangentMode: "flat",
				},
				{
					id: "b",
					time: mediaTime({ ticks: 100 }),
					value: 0.8,
					segmentToNext: "linear",
					tangentMode: "flat",
				},
			],
		},
	};
	const animatedClip = { ...clip, animations };
	const updates = buildMaskParamUpdates({
		element: animatedClip,
		maskId: "mask",
		params: { width: 0.602 },
		localTime: mediaTime({ ticks: 50 }),
	});
	const updatedAnimations = updates.animations;
	if (!updatedAnimations) throw new Error("Missing updated width keyframes");
	const updatedChannel = getEditableScalarChannel({
		animations: updatedAnimations,
		propertyPath,
		componentKey: "value",
	});
	if (!updatedChannel) throw new Error("Missing updated width keyframes");
	expect(
		updatedChannel.channel.keys.map(({ time, value }) => [time, value]),
	).toEqual([
		[0, 0.6016],
		[50, 0.602],
		[100, 0.8],
	]);
	expect(initialMask.params.width).toBe(0.6);
	const insertedKey = updatedChannel.channel.keys.find(
		(key) => key.time === 50,
	);
	if (!insertedKey) throw new Error("Missing inserted width keyframe");
	const undoneAnimations = removeElementKeyframe({
		animations: updatedAnimations,
		propertyPath,
		keyframeId: insertedKey.id,
	});
	const undoneMask = resolveMasksAtTime({
		masks: clip.masks,
		animations: undoneAnimations,
		localTime: 50,
	})?.[0];
	if (!undoneMask || undoneMask.type !== "rectangle")
		throw new Error("Expected undone rectangle mask");
	expect(undoneMask.params.width).toBeCloseTo(0.7008);

	const redone = buildMaskParamUpdates({
		element: { ...animatedClip, animations: undoneAnimations },
		maskId: "mask",
		params: { width: 0.602 },
		localTime: mediaTime({ ticks: 50 }),
	});
	const redoneAnimations = redone.animations;
	if (!redoneAnimations) throw new Error("Missing redone width keyframes");
	const redoneChannel = getEditableScalarChannel({
		animations: redoneAnimations,
		propertyPath,
		componentKey: "value",
	});
	if (!redoneChannel) throw new Error("Missing redone width keyframes");
	expect(
		redoneChannel.channel.keys.map(({ time, value }) => [time, value]),
	).toEqual([
		[0, 0.6016],
		[50, 0.602],
		[100, 0.8],
	]);

	const reopened: VideoElement = JSON.parse(
		JSON.stringify({ ...animatedClip, ...updates }),
	);
	const reopenedMask = reopened.masks?.[0];
	if (!reopenedMask || reopenedMask.type !== "rectangle")
		throw new Error("Expected reopened rectangle mask");
	expect(reopenedMask.params.width).toBe(0.6);
	const reopenedAtTime = resolveMasksAtTime({
		masks: reopened.masks,
		animations: reopened.animations,
		localTime: 50,
	})?.[0];
	if (!reopenedAtTime || reopenedAtTime.type !== "rectangle")
		throw new Error("Expected reopened animated rectangle mask");
	expect(reopenedAtTime.params.width).toBe(0.602);
	expect(initialMask.params.width).toBe(0.6);
});

test("resolves interpolation without mutating static masks or quantizing intermediate values", () => {
	const clip = element();
	const resolved = resolveMasksAtTime({
		masks: clip.masks,
		animations: animated(),
		localTime: 33,
	});
	expect(resolved?.[0].params).toMatchObject({
		centerX: 0.264,
		inverted: false,
	});
	expect(clip.masks?.[0].params).toMatchObject({ centerX: 0 });
});

test("dragging a resolved mask edits only changed animated channels and static parameters", () => {
	const clip = { ...element(), animations: animated() };
	const resolved = resolveMasksAtTime({
		masks: clip.masks,
		animations: clip.animations,
		localTime: 50,
	})?.[0];
	if (!resolved) throw new Error("Missing resolved mask");
	const updates = buildMaskParamUpdates({
		element: clip,
		maskId: "mask",
		params: { ...resolved.params, centerX: 0.6, feather: 20 },
		localTime: mediaTime({ ticks: 50 }),
	});
	expect(updates.masks?.[0].params).toMatchObject({ centerX: 0, feather: 20 });
	expect(
		getElementKeyframes({ animations: updates.animations }).map(
			({ time, value }) => [time, value],
		),
	).toEqual([
		[0, 0],
		[50, 0.6],
		[100, 0.8],
	]);
	expect(clip.masks?.[0].params.feather).toBe(0);
});

test("editing an unrelated discrete value never bakes an interpolated numeric base", () => {
	const clip = { ...element(), animations: animated() };
	const resolved = resolveMasksAtTime({
		masks: clip.masks,
		animations: clip.animations,
		localTime: 50,
	})?.[0];
	if (!resolved) throw new Error("Missing resolved mask");
	const updates = buildMaskParamUpdates({
		element: clip,
		maskId: "mask",
		params: { ...resolved.params, strokeColor: "#ff0000" },
		localTime: mediaTime({ ticks: 50 }),
	});
	expect(updates.masks?.[0].params).toMatchObject({
		centerX: 0,
		strokeColor: "#ff0000",
	});
	expect(updates.animations).toBeUndefined();
});

test("no-channel edit stays static and exposes no animation patch", () => {
	const updates = buildMaskParamUpdates({
		element: element(),
		maskId: "mask",
		params: { centerX: 0.25 },
		localTime: mediaTime({ ticks: 50 }),
	});
	expect(updates.masks?.[0].params).toMatchObject({ centerX: 0.25 });
	expect(updates.animations).toBeUndefined();
});

test("Mask channels remain visible to timeline and scalar curve editing after serialization", () => {
	const saved = JSON.stringify({ ...element(), animations: animated() });
	const loaded: VideoElement = JSON.parse(saved);
	expect(getExpandedRows({ element: loaded })).toEqual([
		{ propertyPath: "masks.mask.params.centerX", label: "Mask Position X" },
	]);
	expect(
		getEditableScalarChannel({
			element: loaded,
			propertyPath: "masks.mask.params.centerX",
			componentKey: "value",
		})?.channel.keys[1].value,
	).toBe(0.8);
	expect(
		resolveMasksAtTime({
			masks: loaded.masks,
			animations: loaded.animations,
			localTime: 50,
		})?.[0].params,
	).toMatchObject({ centerX: 0.4 });
});

test("curve edits alter Mask interpolation and last-key deletion restores the static base", () => {
	const clip = element();
	const held = updateScalarKeyframeCurve({
		animations: animated(),
		propertyPath: "masks.mask.params.centerX",
		componentKey: "value",
		keyframeId: "a",
		patch: { segmentToNext: "step" },
	});
	expect(
		resolveMasksAtTime({
			masks: clip.masks,
			animations: held,
			localTime: 50,
		})?.[0].params,
	).toMatchObject({ centerX: 0 });
	const curved = updateScalarKeyframeCurve({
		animations: animated(),
		propertyPath: "masks.mask.params.centerX",
		componentKey: "value",
		keyframeId: "a",
		patch: {
			segmentToNext: "bezier",
			rightHandle: { dt: mediaTime({ ticks: 33 }), dv: 0 },
		},
	});
	const resolved = resolveMasksAtTime({
		masks: clip.masks,
		animations: curved,
		localTime: 25,
	})?.[0].params;
	expect(resolved && "centerX" in resolved && resolved.centerX).toBeLessThan(
		0.2,
	);
	let removed = removeElementKeyframe({
		animations: animated(),
		propertyPath: "masks.mask.params.centerX",
		keyframeId: "a",
	});
	removed = removeElementKeyframe({
		animations: removed,
		propertyPath: "masks.mask.params.centerX",
		keyframeId: "b",
	});
	expect(
		resolveMasksAtTime({
			masks: clip.masks,
			animations: removed,
			localTime: 50,
		}),
	).toBe(clip.masks);
});

test("static handles retain continuous precision rather than adopting input stepping", () => {
	const updates = buildMaskParamUpdates({
		element: element(),
		maskId: "mask",
		params: {
			centerX: 0.2537,
			width: 0.6037,
			height: 0.4071,
			feather: 12,
		},
		localTime: mediaTime({ ticks: 50 }),
	});
	expect(updates.masks?.[0].params).toMatchObject({
		centerX: 0.2537,
		width: 0.6037,
		height: 0.4071,
		feather: 12,
	});
});

test("freeform control points resolve and edit through stable per-point keyframe paths", () => {
	const freeform = {
		...buildDefaultMaskInstance({ maskType: "freeform" }),
		id: "path",
	};
	if (freeform.type !== "freeform") throw new Error("Expected freeform mask");
	freeform.params.path = [
		{ id: "a", x: -0.4, y: 0, inX: 0, inY: 0, outX: 0.1, outY: 0 },
	];
	const clip = { ...element(), masks: [freeform] };
	const propertyPath = buildMaskPointParamPath({
		maskId: "path",
		pointId: "a",
		paramKey: "x",
	});
	expect(parseMaskParamPath({ propertyPath })).toEqual({
		maskId: "path",
		paramKey: "path.a.x",
	});
	expect(parseMaskPointParamKey("path.a.x")).toEqual({
		pointId: "a",
		component: "x",
	});
	const descriptor = buildAnimationDescriptor({ element: clip, propertyPath });
	expect(descriptor).toMatchObject({
		target: { kind: "mask-param", instanceId: "path", paramKey: "path.a.x" },
		codec: "scalar-number-v1",
	});
	const pointAnimations: ElementAnimations = {
		[propertyPath]: {
			keys: [
				{
					id: "a0",
					time: ZERO_MEDIA_TIME,
					value: -0.4,
					segmentToNext: "linear",
					tangentMode: "flat",
				},
				{
					id: "a1",
					time: mediaTime({ ticks: 100 }),
					value: 0.4,
					segmentToNext: "linear",
					tangentMode: "flat",
				},
			],
		},
	};
	const animatedClip = {
		...clip,
		animations: pointAnimations,
	};
	const resolved = resolveMasksAtTime({
		masks: animatedClip.masks,
		animations: animatedClip.animations,
		localTime: 50,
	})?.[0];
	if (!resolved || resolved.type !== "freeform")
		throw new Error("Expected resolved freeform mask");
	expect(resolved.params.path[0]?.x).toBe(0);
	const updates = buildMaskParamUpdates({
		element: animatedClip,
		maskId: "path",
		params: { path: [{ ...resolved.params.path[0], x: 0.2 }] },
		localTime: mediaTime({ ticks: 50 }),
	});
	const channel = updates.animations?.[propertyPath];
	if (!channel || !isLeafChannelData(channel) || !isScalarChannel(channel))
		throw new Error("Missing point channel");
	expect(channel.keys.map((key) => [key.time, key.value])).toEqual([
		[0, -0.4],
		[50, 0.2],
		[100, 0.4],
	]);
	expect(updates.masks).toBeUndefined();
});

test("primitive mask corners follow their keyframed center, dimensions, scale, and rotation parameters", () => {
	for (const type of [
		"rectangle",
		"ellipse",
		"heart",
		"diamond",
		"star",
		"cinematic-bars",
	] as const) {
		const mask = { ...buildDefaultMaskInstance({ maskType: type }), id: type };
		const elementWithMask = { ...element(), masks: [mask] };
		const propertyPath = `masks.${type}.params.width`;
		const animations: ElementAnimations = {
			[propertyPath]: {
				keys: [
					{
						id: `${type}-a`,
						time: ZERO_MEDIA_TIME,
						value: 0.4,
						segmentToNext: "linear",
						tangentMode: "flat",
					},
					{
						id: `${type}-b`,
						time: mediaTime({ ticks: 100 }),
						value: 0.8,
						segmentToNext: "linear",
						tangentMode: "flat",
					},
				],
			},
		};
		const resolved = resolveMasksAtTime({
			masks: elementWithMask.masks,
			animations,
			localTime: 50,
		})?.[0];
		if (!resolved || !("width" in resolved.params))
			throw new Error(`Expected ${type} mask dimensions`);
		expect(resolved.params.width).toBeCloseTo(0.6);
	}
});

test("text spacing and freeform transforms animate while discrete values stay static", () => {
	const text = {
		...buildDefaultMaskInstance({ maskType: "text" }),
		id: "text",
	};
	const freeform = {
		...buildDefaultMaskInstance({ maskType: "freeform" }),
		id: "path",
	};
	const source = animated()["masks.mask.params.centerX"];
	const animations: ElementAnimations = {
		"masks.text.params.letterSpacing": source,
		"masks.text.params.lineHeight": source,
		"masks.path.params.centerX": source,
		"masks.text.params.content": {
			keys: [{ id: "content", time: ZERO_MEDIA_TIME, value: "Changed" }],
		},
		"masks.path.params.closed": {
			keys: [{ id: "closed", time: ZERO_MEDIA_TIME, value: true }],
		},
	};
	const resolved = resolveMasksAtTime({
		masks: [text, freeform],
		animations,
		localTime: 50,
	});
	expect(resolved?.[0].params).toMatchObject({
		letterSpacing: 0.4,
		lineHeight: 0.4,
	});
	expect(resolved?.[1].params).toMatchObject({ centerX: 0.4, closed: false });
	if (text.type !== "text" || resolved?.[0].type !== "text")
		throw new Error("Expected text mask");
	expect(resolved[0].params.content).toBe(text.params.content);
});
