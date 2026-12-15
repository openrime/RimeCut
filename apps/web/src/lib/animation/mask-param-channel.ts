import type { ElementAnimations } from "./types";
import type { Mask } from "@/lib/masks/types";
import type { MaskableElement } from "@/lib/timeline";
import type { MediaTime } from "@/lib/wasm";
import type { NumberParamDefinition } from "@/lib/params";
import { masksRegistry } from "@/lib/masks/registry";
import {
	coerceParamValue,
	getParamChannelLayout,
	getParamDefaultInterpolation,
	NUMBER_CHANNEL_LAYOUT,
} from "@/lib/params";
import { hasKeyframesForPath } from "./keyframe-query";
import { upsertPathKeyframe } from "./keyframes";
import { resolveAnimationPathValueAtTime } from "./resolve";

const MASK_NUMBER_KEYS: Record<string, true> = {
	centerX: true,
	centerY: true,
	width: true,
	height: true,
	rotation: true,
	scale: true,
	feather: true,
	strokeWidth: true,
	fontSize: true,
	letterSpacing: true,
	lineHeight: true,
};

export const FREEFORM_MASK_POINT_KEYS = [
	"x",
	"y",
	"inX",
	"inY",
	"outX",
	"outY",
] as const;
export type FreeformMaskPointKey = (typeof FREEFORM_MASK_POINT_KEYS)[number];

export function buildMaskPointParamPath({
	maskId,
	pointId,
	paramKey,
}: {
	maskId: string;
	pointId: string;
	paramKey: FreeformMaskPointKey;
}): string {
	return `masks.${maskId}.params.path.${pointId}.${paramKey}`;
}

export function buildMaskParamPath({
	maskId,
	paramKey,
}: {
	maskId: string;
	paramKey: string;
}): string {
	return `masks.${maskId}.params.${paramKey}`;
}

export function parseMaskParamPath({
	propertyPath,
}: {
	propertyPath: string;
}): { maskId: string; paramKey: string } | null {
	const match = /^masks\.([^.]+)\.params\.(.+)$/.exec(propertyPath);
	return match &&
		(Object.hasOwn(MASK_NUMBER_KEYS, match[2]) ||
			parseMaskPointParamKey(match[2]))
		? { maskId: match[1], paramKey: match[2] }
		: null;
}

export function parseMaskPointParamKey(
	paramKey: string,
): { pointId: string; component: FreeformMaskPointKey } | null {
	const match = /^path\.([^.]+)\.(x|y|inX|inY|outX|outY)$/.exec(paramKey);
	return match
		? { pointId: match[1], component: match[2] as FreeformMaskPointKey }
		: null;
}

export function readMaskNumberParam(
	mask: Mask,
	paramKey: string,
): number | undefined {
	const point = parseMaskPointParamKey(paramKey);
	const value = point
		? mask.type === "freeform"
			? mask.params.path.find(({ id }) => id === point.pointId)?.[
					point.component
				]
			: undefined
		: Reflect.get(mask.params, paramKey);
	return typeof value === "number" ? value : undefined;
}

export function writeMaskNumberParam(
	mask: Mask,
	paramKey: string,
	value: number,
): Mask {
	const point = parseMaskPointParamKey(paramKey);
	if (point) {
		if (mask.type !== "freeform") return mask;
		return {
			...mask,
			params: {
				...mask.params,
				path: mask.params.path.map((candidate) =>
					candidate.id === point.pointId
						? { ...candidate, [point.component]: value }
						: candidate,
				),
			},
		};
	}
	return { ...mask, params: { ...mask.params, [paramKey]: value } } as Mask;
}

export function getMaskPointParams(mask: Mask): NumberParamDefinition[] {
	if (mask.type !== "freeform") return [];
	return mask.params.path.flatMap((point) =>
		FREEFORM_MASK_POINT_KEYS.map((component) => ({
			key: `path.${point.id}.${component}`,
			label: `mask.point_${component}`,
			type: "number" as const,
			default: 0,
			step: 0.001,
			minFractionDigits: 3,
		})),
	);
}

export function isMaskParamPath(propertyPath: string): boolean {
	return parseMaskParamPath({ propertyPath }) !== null;
}

/** Registry limits describe displayed units; animation channels store native units. */
export function getMaskNumberParamDefinition({
	mask,
	paramKey,
}: {
	mask: Mask;
	paramKey: string;
}): NumberParamDefinition | null {
	const point = parseMaskPointParamKey(paramKey);
	if (point) {
		if (readMaskNumberParam(mask, paramKey) === undefined) return null;
		return {
			key: paramKey,
			label: `mask.point_${point.component}`,
			type: "number",
			default: 0,
			step: 0.001,
			minFractionDigits: 3,
		};
	}
	if (!Object.hasOwn(MASK_NUMBER_KEYS, paramKey)) return null;
	const param = masksRegistry
		.get(mask.type)
		.params.find((candidate) => candidate.key === paramKey);
	if (!param || param.type !== "number" || param.keyframable === false)
		return null;
	const multiplier =
		param.unit === "percent"
			? 100 / (param.max ?? 100)
			: (param.displayMultiplier ?? 1);
	return {
		...param,
		min:
			param.unit === "percent"
				? 0
				: param.min === undefined
					? undefined
					: param.min / multiplier,
		max:
			param.unit === "percent"
				? param.max
				: param.max === undefined
					? undefined
					: param.max / multiplier,
		step: (param.unit === "percent" ? 1 : param.step) / multiplier,
		displayMultiplier: multiplier,
	};
}

export function resolveMasksAtTime({
	masks,
	animations,
	localTime,
}: {
	masks: Mask[] | undefined;
	animations: ElementAnimations | undefined;
	localTime: number;
}): Mask[] | undefined {
	if (!masks || !animations) return masks;
	let changed = false;
	const resolved = masks.map((mask) => {
		let params = mask.params;
		for (const param of [
			...masksRegistry.get(mask.type).params,
			...getMaskPointParams(mask),
		]) {
			if (
				param.type !== "number" ||
				(!Object.hasOwn(MASK_NUMBER_KEYS, param.key) &&
					!parseMaskPointParamKey(param.key)) ||
				param.keyframable === false
			)
				continue;
			const propertyPath = buildMaskParamPath({
				maskId: mask.id,
				paramKey: param.key,
			});
			if (!animations[propertyPath]) continue;
			const baseValue = readMaskNumberParam(mask, param.key);
			const value = resolveAnimationPathValueAtTime({
				animations,
				propertyPath,
				localTime: Math.max(0, localTime),
				fallbackValue:
					typeof baseValue === "number" ? baseValue : param.default,
			});
			const definition = getMaskNumberParamDefinition({
				mask,
				paramKey: param.key,
			});
			const bounded = Math.min(
				definition?.max ?? Infinity,
				Math.max(definition?.min ?? -Infinity, value),
			);
			if (bounded === baseValue) continue;
			params = writeMaskNumberParam(
				{ ...mask, params } as Mask,
				param.key,
				bounded,
			).params;
		}
		if (params === mask.params) return mask;
		changed = true;
		return { ...mask, params } as Mask;
	});
	return changed ? resolved : masks;
}

/** Split a proposed interaction into animated edits and static edits, never baking resolved bases. */
export function buildMaskParamUpdates({
	element,
	maskId,
	params,
	localTime,
}: {
	element: MaskableElement;
	maskId: string;
	params: Partial<Mask["params"]>;
	localTime: MediaTime;
}): Partial<MaskableElement> {
	const mask = element.masks?.find((candidate) => candidate.id === maskId);
	if (!mask) return {};
	const resolved =
		resolveMasksAtTime({
			masks: [mask],
			animations: element.animations,
			localTime,
		})?.[0] ?? mask;
	let baseParams = mask.params;
	let animations = element.animations;
	for (const [key, value] of Object.entries(params)) {
		if (key === "path" && mask.type === "freeform" && Array.isArray(value)) {
			const resolvedMask = resolved as Extract<Mask, { type: "freeform" }>;
			const sourceById = new Map(
				mask.params.path.map((point) => [point.id, point]),
			);
			const resolvedById = new Map(
				resolvedMask.params.path.map((point) => [point.id, point]),
			);
			const nextPath = value as typeof mask.params.path;
			let topologyChanged = nextPath.length !== mask.params.path.length;
			const basePath = nextPath.map((point) => {
				const source = sourceById.get(point.id);
				const atTime = resolvedById.get(point.id);
				if (!source || !atTime) {
					topologyChanged = true;
					return point;
				}
				let basePoint = source;
				for (const component of FREEFORM_MASK_POINT_KEYS) {
					if (point[component] === atTime[component]) continue;
					const propertyPath = buildMaskPointParamPath({
						maskId,
						pointId: point.id,
						paramKey: component,
					});
					if (hasKeyframesForPath({ animations, propertyPath })) {
						animations = upsertPathKeyframe({
							animations,
							propertyPath,
							time: localTime,
							value: point[component],
							channelLayout: NUMBER_CHANNEL_LAYOUT,
							interpolation: "linear",
							coerceValue: ({ value: next }) =>
								typeof next === "number" && Number.isFinite(next) ? next : null,
						});
					} else {
						basePoint = { ...basePoint, [component]: point[component] };
					}
				}
				return basePoint;
			});
			if (
				mask.params.path.some(
					(point) => !nextPath.some((next) => next.id === point.id),
				)
			)
				topologyChanged = true;
			if (
				topologyChanged ||
				basePath.some((point, index) => point !== mask.params.path[index])
			) {
				baseParams = { ...baseParams, path: basePath };
			}
			continue;
		}
		if (
			value === undefined ||
			Object.is(value, Reflect.get(resolved.params, key))
		)
			continue;
		const param = getMaskNumberParamDefinition({ mask, paramKey: key });
		const propertyPath = buildMaskParamPath({ maskId, paramKey: key });
		if (param && hasKeyframesForPath({ animations, propertyPath })) {
			if (typeof value !== "number" || !Number.isFinite(value)) continue;
			animations = upsertPathKeyframe({
				animations,
				propertyPath,
				time: localTime,
				value,
				channelLayout: getParamChannelLayout({ param }),
				interpolation: getParamDefaultInterpolation({ param }),
				coerceValue: ({ value: next }) =>
					coerceParamValue({ param, value: next }),
			});
		} else {
			baseParams = { ...baseParams, [key]: value };
		}
	}
	return {
		...(baseParams !== mask.params && {
			masks: element.masks?.map((candidate) =>
				candidate.id === maskId
					? ({ ...candidate, params: baseParams } as Mask)
					: candidate,
			),
		}),
		...(animations !== element.animations && { animations }),
	};
}
