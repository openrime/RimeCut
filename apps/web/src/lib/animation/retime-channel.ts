import type {
	ElementKeyframe,
	ScalarAnimationChannel,
	ScalarCurveKeyframePatch,
	AnimationInterpolation,
} from "./types";
import type {
	TimelineElement,
	RetimeConfig,
	RetimeSpeedPoint,
} from "@/lib/timeline";
import { isRetimableElement } from "@/lib/timeline";
import {
	getClipTimeAtSourceTime,
	getSourceTimeAtClipTime,
	getEffectiveRateAt,
	normalizeRetime,
} from "@/lib/retime";
import {
	clampRetimeRate,
	MIN_RETIME_RATE,
	MAX_RETIME_RATE,
} from "@/lib/retime/rate";
import { roundMediaTime, type MediaTime } from "@/lib/wasm";
import { generateUUID } from "@/utils/id";

export const RETIME_SPEED_PATH = "retime.speed";

export function getRetimeSourceChannel({
	element,
}: {
	element: TimelineElement;
}): ScalarAnimationChannel | undefined {
	if (!isRetimableElement(element) || element.retime?.mode !== "curve")
		return undefined;
	return {
		keys: element.retime.points
			.map(({ sourceTime, rate, ...point }) => ({
				...point,
				time: sourceTime,
				value: rate,
			}))
			.sort((a, b) => a.time - b.time),
	};
}

export function getRetimeSourceTime({
	element,
	time,
}: {
	element: TimelineElement;
	time: number;
}): MediaTime {
	if (!isRetimableElement(element))
		throw new Error("Speed keyframes require video or audio.");
	return roundMediaTime({
		time:
			element.trimStart +
			getSourceTimeAtClipTime({
				clipTime: time,
				retime: element.retime,
				sourceStart: element.trimStart,
			}),
	});
}

export function getRetimeKeyframes({
	element,
}: {
	element: TimelineElement;
}): ElementKeyframe[] {
	if (!isRetimableElement(element) || element.retime?.mode !== "curve")
		return [];
	const sourceEnd =
		element.sourceDuration !== undefined
			? element.sourceDuration - element.trimEnd
			: element.trimStart +
				getSourceTimeAtClipTime({
					clipTime: element.duration,
					retime: element.retime,
					sourceStart: element.trimStart,
				});
	return element.retime.points
		.filter(
			(point) =>
				point.sourceTime >= element.trimStart &&
				point.sourceTime <= sourceEnd + 0.5,
		)
		.map((point) => ({
			propertyPath: RETIME_SPEED_PATH,
			id: point.id,
			time: roundMediaTime({
				time: getClipTimeAtSourceTime({
					sourceTime: point.sourceTime - element.trimStart,
					retime: element.retime,
					sourceStart: element.trimStart,
				}),
			}),
			value: point.rate,
			interpolation:
				point.segmentToNext === "step" ? "hold" : point.segmentToNext,
		}));
}

export function upsertRetimeKeyframe({
	element,
	time,
	value,
	keyframeId,
	interpolation,
	sourceTime,
}: {
	element: TimelineElement;
	time: MediaTime;
	value: unknown;
	keyframeId?: string;
	interpolation?: AnimationInterpolation;
	sourceTime?: MediaTime;
}): RetimeConfig | undefined {
	if (!isRetimableElement(element))
		throw new Error("Speed keyframes require video or audio.");
	if (typeof value !== "number" || !Number.isFinite(value))
		throw new Error("Speed must be finite.");
	const points = element.retime?.mode === "curve" ? element.retime.points : [];
	const boundedTime = Math.max(0, Math.min(time, element.duration));
	const projectedKey =
		sourceTime === undefined
			? getRetimeKeyframes({ element }).find(
					(key) =>
						key.time === boundedTime &&
						(keyframeId === undefined || key.id === keyframeId),
				)
			: undefined;
	const anchoredPoint = points.find((point) => point.id === projectedKey?.id);
	const source =
		sourceTime ??
		anchoredPoint?.sourceTime ??
		getRetimeSourceTime({ element, time: boundedTime });
	if (!Number.isFinite(source))
		throw new Error("Speed point time must be finite.");
	const previous =
		points.find((point) => point.id === keyframeId) ??
		anchoredPoint ??
		points.find((point) => point.sourceTime === source);
	const id = keyframeId ?? previous?.id ?? generateUUID();
	const point: RetimeSpeedPoint = {
		...previous,
		id,
		sourceTime: source,
		rate: clampRetimeRate({ rate: value }),
		segmentToNext:
			interpolation === "hold"
				? "step"
				: (interpolation ?? previous?.segmentToNext ?? "linear"),
		tangentMode: previous?.tangentMode ?? "auto",
	};
	if (new Set(points.map((point) => point.id)).size !== points.length)
		throw new Error("Speed point IDs must be unique.");
	// Last edit wins a source-time collision; the edited stable ID survives.
	return normalizeRetime({
		retime: {
			...(element.retime?.mode === "curve" ? element.retime : {}),
			mode: "curve",
			maintainPitch: element.retime?.maintainPitch,
			points: [
				...points.filter((p) => p.id !== id && p.sourceTime !== source),
				point,
			],
		},
	});
}

export function removeRetimeKeyframe({
	element,
	keyframeId,
	valueAtPlayhead,
}: {
	element: TimelineElement;
	keyframeId: string;
	valueAtPlayhead?: unknown;
}): RetimeConfig | undefined {
	if (!isRetimableElement(element) || element.retime?.mode !== "curve")
		return isRetimableElement(element) ? element.retime : undefined;
	const points = element.retime.points.filter(
		(point) => point.id !== keyframeId,
	);
	if (points.length)
		return normalizeRetime({ retime: { ...element.retime, points } });
	const removed = element.retime.points.find(
		(point) => point.id === keyframeId,
	);
	if (typeof valueAtPlayhead === "number" && !Number.isFinite(valueAtPlayhead))
		throw new Error("Speed must be finite.");
	const rate =
		typeof valueAtPlayhead === "number"
			? valueAtPlayhead
			: (removed?.rate ?? 1);
	return normalizeRetime({
		retime: {
			rate,
			...(element.retime.maintainPitch ? { maintainPitch: true } : {}),
		},
	});
}

export function patchRetimeKeyframe({
	element,
	keyframeId,
	patch,
}: {
	element: TimelineElement;
	keyframeId: string;
	patch: ScalarCurveKeyframePatch;
}): RetimeConfig | undefined {
	if (!isRetimableElement(element) || element.retime?.mode !== "curve")
		return undefined;
	for (const [side, handle] of [
		["left", patch.leftHandle],
		["right", patch.rightHandle],
	] as const) {
		if (
			handle &&
			(!Number.isInteger(handle.dt) ||
				!Number.isFinite(handle.dv) ||
				(side === "left" ? handle.dt > 0 : handle.dt < 0))
		)
			throw new Error(
				"Speed handles must use signed source ticks and finite rate deltas.",
			);
	}
	if (
		patch.segmentToNext !== undefined &&
		!["step", "linear", "bezier"].includes(patch.segmentToNext)
	)
		throw new Error("Unknown speed interpolation.");
	if (
		patch.tangentMode !== undefined &&
		!["auto", "aligned", "broken", "flat"].includes(patch.tangentMode)
	)
		throw new Error("Unknown speed tangent mode.");
	const points = element.retime.points.map((point) => {
		if (point.id !== keyframeId) return point;
		const next = { ...point, ...patch };
		for (const side of ["leftHandle", "rightHandle"] as const) {
			const handle = next[side];
			if (handle === null) delete next[side];
			else if (handle)
				next[side] = {
					...handle,
					dv: Math.max(
						MIN_RETIME_RATE - point.rate,
						Math.min(MAX_RETIME_RATE - point.rate, handle.dv),
					),
				};
		}
		return next as RetimeSpeedPoint;
	});
	return normalizeRetime({ retime: { ...element.retime, points } });
}

export function getRetimeRateAt({
	element,
	time,
}: {
	element: TimelineElement;
	time: MediaTime;
}): number {
	return isRetimableElement(element)
		? getEffectiveRateAt({
				retime: element.retime,
				clipTime: time,
				sourceStart: element.trimStart,
			})
		: 1;
}
