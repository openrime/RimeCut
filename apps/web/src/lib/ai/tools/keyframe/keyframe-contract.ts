import {
	getKeyframeAtTime,
	getKeyframeById,
} from "@/lib/animation/keyframe-query";
import { getEditableScalarChannels } from "@/lib/animation/graph-channels";
import { getScalarSegmentInterpolation } from "@/lib/animation/interpolation";
import { getChannelEntriesFromData } from "@/lib/animation/channel-data";
import { RETIME_SPEED_PATH } from "@/lib/animation/retime-channel";
import { getClipTimeAtSourceTime } from "@/lib/retime";
import type {
	AnimationInterpolation,
	ElementKeyframe,
} from "@/lib/animation/types";
import type { ParamValue } from "@/lib/params";
import { resolveAnimationTarget } from "@/lib/timeline/animation-targets";
import { isRetimableElement, type TimelineElement } from "@/lib/timeline";
import { generateUUID } from "@/utils/id";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import type { MediaTime } from "@/lib/wasm";
import type { ToolContext } from "../tool-context";

export const keyframeValueSchema = {
	anyOf: [{ type: "number" }, { type: "string" }, { type: "boolean" }],
	description:
		"Native parameter value; colors use CSS color strings. Discover paths and units with list_animatable_properties.",
};

interface KeyframeWrite {
	trackId: string;
	elementId: string;
	propertyPath: string;
	time: MediaTime;
	value: ParamValue;
	interpolation: AnimationInterpolation;
	keyframeId: string;
}

export type PreparedKeyframe =
	| { payload: KeyframeWrite; error?: never }
	| { payload?: never; error: string };

export function validateTarget(element: TimelineElement, path: unknown) {
	if (typeof path !== "string" || path.length === 0) return false;
	return path === RETIME_SPEED_PATH
		? isRetimableElement(element)
		: resolveAnimationTarget({ element, path }) !== null;
}

export function localTime(
	ctx: ToolContext,
	element: TimelineElement,
	value: unknown,
) {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value < 0 ||
		value > element.duration / TICKS_PER_SECOND
	)
		return null;
	const time = ctx.convert.toTicks(value);
	return Number.isSafeInteger(time) && time >= 0 && time <= element.duration
		? time
		: null;
}

export function prepareKeyframe(
	ctx: ToolContext,
	args: Record<string, unknown>,
): PreparedKeyframe {
	if (typeof args.elementId !== "string")
		return { error: "elementId is required." };
	const resolved = ctx.resolve.element(args.elementId);
	if (!resolved) return { error: `Element "${args.elementId}" not found.` };
	const path = args.propertyPath;
	if (typeof path !== "string" || !validateTarget(resolved.element, path))
		return {
			error: `Animation target "${path}" is unavailable. Use list_animatable_properties.`,
		};
	const time = localTime(ctx, resolved.element, args.time);
	if (time === null)
		return {
			error:
				"Time must be finite local seconds between 0 and element duration.",
		};
	const value = args.value;
	if (
		(typeof value !== "number" &&
			typeof value !== "string" &&
			typeof value !== "boolean") ||
		(typeof value === "number" && !Number.isFinite(value))
	)
		return {
			error:
				"Value must be a finite number, string, or boolean matching the target.",
		};
	const target =
		path === RETIME_SPEED_PATH
			? null
			: resolveAnimationTarget({ element: resolved.element, path });
	const coerced = target
		? target.coerceValue({ value })
		: typeof value === "number"
			? value
			: null;
	if (
		coerced === null ||
		(typeof coerced === "number" && !Number.isFinite(coerced))
	)
		return { error: "Value does not match the animation target." };
	if (
		target?.channelLayout.kind === "composite" &&
		(typeof coerced !== "string" || !target.channelLayout.decompose(coerced))
	)
		return { error: "Invalid color value." };
	const interpolation =
		args.interpolation === undefined
			? (target?.defaultInterpolation ?? "linear")
			: args.interpolation;
	if (
		interpolation !== "linear" &&
		interpolation !== "hold" &&
		interpolation !== "bezier"
	)
		return { error: "Interpolation must be linear, hold, or bezier." };
	if (
		target?.channelLayout.kind === "leaf" &&
		target.channelLayout.component.valueKind === "discrete" &&
		interpolation !== "hold"
	)
		return { error: "Discrete targets require hold interpolation." };
	return {
		payload: {
			trackId: resolved.track.id,
			elementId: resolved.element.id,
			propertyPath: path,
			time,
			value: coerced as ParamValue,
			interpolation: interpolation as AnimationInterpolation,
			keyframeId:
				getKeyframeAtTime({
					element: resolved.element,
					propertyPath: path,
					time,
				})?.id ?? generateUUID(),
		},
	};
}

function serializeKeyframe(
	element: TimelineElement,
	keyframe: ElementKeyframe,
) {
	const scalar = getEditableScalarChannels({
		element,
		propertyPath: keyframe.propertyPath,
	});
	const sourceTime = scalar?.channels
		.flatMap(({ channel }) => channel.keys)
		.find((key) => key.id === keyframe.id)?.time;
	const handleSeconds = (dt: number) => {
		if (
			keyframe.propertyPath !== RETIME_SPEED_PATH ||
			!isRetimableElement(element) ||
			sourceTime === undefined
		)
			return dt / TICKS_PER_SECOND;
		return (
			(getClipTimeAtSourceTime({
				sourceTime: sourceTime + dt - element.trimStart,
				retime: element.retime,
				sourceStart: element.trimStart,
			}) -
				keyframe.time) /
			TICKS_PER_SECOND
		);
	};
	const components =
		scalar?.channels.flatMap(({ componentKey, channel }) =>
			channel.keys
				.filter(
					(key) =>
						key.time ===
						(keyframe.propertyPath === RETIME_SPEED_PATH
							? sourceTime
							: keyframe.time),
				)
				.map((key) => ({
					componentKey,
					id: key.id,
					value: key.value,
					interpolation: getScalarSegmentInterpolation({
						segment: key.segmentToNext,
					}),
					segmentToNext: key.segmentToNext,
					tangentMode: key.tangentMode,
					leftHandle: key.leftHandle
						? { dt: handleSeconds(key.leftHandle.dt), dv: key.leftHandle.dv }
						: null,
					rightHandle: key.rightHandle
						? { dt: handleSeconds(key.rightHandle.dt), dv: key.rightHandle.dv }
						: null,
				})),
		) ?? [];
	return {
		...keyframe,
		time: keyframe.time / TICKS_PER_SECOND,
		timeUnit: "local seconds",
		curveTimeUnit: "local seconds",
		...(keyframe.propertyPath === RETIME_SPEED_PATH && sourceTime !== undefined
			? { sourceTime: sourceTime / TICKS_PER_SECOND }
			: {}),
		components,
	};
}

export function persistedKeyframe(
	ctx: ToolContext,
	ref: { elementId: string; propertyPath: string; keyframeId: string },
) {
	const current = ctx.resolve.element(ref.elementId)?.element;
	const keyframe = current
		? getKeyframeById({
				element: current,
				propertyPath: ref.propertyPath,
				keyframeId: ref.keyframeId,
			})
		: null;
	return current && keyframe ? serializeKeyframe(current, keyframe) : null;
}

export function queryPathKeys(element: TimelineElement, propertyPath: string) {
	const ids =
		propertyPath === RETIME_SPEED_PATH
			? (getEditableScalarChannels({ element, propertyPath })?.channels.flatMap(
					({ channel }) => channel.keys.map((key) => key.id),
				) ?? [])
			: getChannelEntriesFromData({
					data: element.animations?.[propertyPath],
				}).flatMap(([, channel]) => channel.keys.map((key) => key.id));
	const seen = new Set<number>();
	return ids
		.flatMap((keyframeId) => {
			const key = getKeyframeById({ element, propertyPath, keyframeId });
			if (!key || seen.has(key.time)) return [];
			seen.add(key.time);
			return [serializeKeyframe(element, key)];
		})
		.sort((a, b) => a.time - b.time);
}
