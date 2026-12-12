import type {
	TimelineAnimationAction,
	TimelineAnimationDescriptor,
	TimelineAnimationPasteItem,
	TimelineAnimationPrecision,
	TimelineRetimeAction,
} from "@rimecut/api/headless";

type WithoutAnimationDescriptor<Action> = Action extends unknown
	? Omit<Action, "descriptor" | "keyframeId"> &
			(Action extends { descriptor: TimelineAnimationDescriptor }
				? { descriptor?: TimelineAnimationDescriptor }
				: unknown) &
			(Action extends {
				action: "upsert" | "property-value";
				keyframeId: string;
			}
				? { keyframeId?: string }
				: Action extends { keyframeId: string }
					? { keyframeId: string }
					: unknown)
	: never;

type PublicPasteItem = TimelineAnimationPasteItem extends infer Item
	? Item extends {
			propertyPath: string;
			descriptor: TimelineAnimationDescriptor;
			keyframeId: string;
		}
		? Omit<Item, "descriptor" | "keyframeId"> & {
				descriptor?: TimelineAnimationDescriptor;
				keyframeId?: string;
			}
		: Item
	: never;

export type PublicAnimationAction =
	| WithoutAnimationDescriptor<
			Exclude<TimelineAnimationAction, { action: "paste" }>
	  >
	| { action: "paste"; items: readonly PublicPasteItem[] };

export type PublicAnimationIntent = {
	kind: "animation";
	trackId: string;
	elementId: string;
	gestureToken?: string;
	/**
	 * Opt-in numeric execution hint forwarded to the resolved descriptor.
	 * `"continuous"` persists finite f64 values without step snapping; omit it
	 * for panel/tool edits that keep the descriptor's step contract.
	 */
	precision?: TimelineAnimationPrecision;
} & PublicAnimationAction;

type PublicRetimeAction = TimelineRetimeAction extends infer Action
	? Action extends { action: "upsert-point"; keyframeId: string }
		? Omit<Action, "keyframeId"> & { keyframeId?: string }
		: Action
	: never;

export type PublicRetimeIntent = {
	kind: "retime";
	trackId: string;
	elementId: string;
	gestureToken?: string;
} & PublicRetimeAction;

export type AnimationIntent = PublicAnimationIntent | PublicRetimeIntent;
import type { GraphicDefinition } from "@/lib/graphics/types";

export type PreviewAnimationIntent = AnimationIntent & { gestureToken: string };

import type { TimelineAnimationCodec } from "@rimecut/api/headless";
import { parseEffectParamPath } from "@/lib/animation/effect-param-channel";
import { parseGraphicParamPath } from "@/lib/animation/graphic-param-channel";
import {
	getMaskNumberParamDefinition,
	parseMaskParamPath,
} from "@/lib/animation/mask-param-channel";
import { getGraphicDefinition } from "@/lib/graphics";
import { effectsRegistry, registerDefaultEffects } from "@/lib/effects";
import { masksRegistry } from "@/lib/masks/registry";
import { getParamChannelLayout, type ParamDefinition } from "@/lib/params";
import { getElementParam } from "@/lib/params/registry";
import {
	isMaskableElement,
	isVisualElement,
} from "@/lib/timeline/element-utils";
import type { TimelineElement } from "@/lib/timeline";

/** Build portable animation metadata from the same live registries as native editing. */
export function buildAnimationDescriptor({
	element,
	propertyPath,
	precision,
}: {
	element: TimelineElement;
	propertyPath: string;
	precision?: TimelineAnimationPrecision;
}): TimelineAnimationDescriptor | null {
	let param: ParamDefinition | undefined;
	let target: TimelineAnimationDescriptor["target"];

	const maskTarget = parseMaskParamPath({ propertyPath });
	if (maskTarget) {
		if (!isMaskableElement(element)) return null;
		const mask = element.masks?.find(({ id }) => id === maskTarget.maskId);
		if (!mask || !masksRegistry.has(mask.type)) return null;
		param =
			getMaskNumberParamDefinition({ mask, paramKey: maskTarget.paramKey }) ??
			undefined;
		if (!param || param.type !== "number" || param.keyframable === false)
			return null;
		target = {
			kind: "mask-param",
			elementType: element.type,
			paramKey: param.key,
			definitionId: mask.type,
			instanceId: mask.id,
		};
	} else {
		const effectTarget = parseEffectParamPath({ propertyPath });
		const graphicTarget = parseGraphicParamPath({ propertyPath });
		if (effectTarget) {
			if (!isVisualElement(element)) return null;
			const effect = element.effects?.find(
				({ id }) => id === effectTarget.effectId,
			);
			if (!effect) return null;
			registerDefaultEffects();
			if (!effectsRegistry.has(effect.type)) return null;
			param = effectsRegistry
				.get(effect.type)
				.params.find(({ key }) => key === effectTarget.paramKey);
			if (!param) return null;
			target = {
				kind: "effect-param",
				elementType: element.type,
				paramKey: param.key,
				definitionId: effect.type,
				instanceId: effect.id,
			};
		} else if (graphicTarget) {
			if (element.type !== "graphic") return null;
			let definition: GraphicDefinition;
			try {
				definition = getGraphicDefinition({
					definitionId: element.definitionId,
				});
			} catch {
				return null;
			}
			param = definition.params.find(
				({ key }) => key === graphicTarget.paramKey,
			);
			if (!param) return null;
			target = {
				kind: "graphic-param",
				elementType: element.type,
				paramKey: param.key,
				definitionId: definition.id,
			};
		} else {
			param = getElementParam({ element, key: propertyPath }) ?? undefined;
			if (!param) return null;
			target = {
				kind: "element-param",
				elementType: element.type,
				paramKey: param.key,
			};
		}
	}

	if (param.keyframable === false) return null;
	const layout = getParamChannelLayout({ param });
	let codec: TimelineAnimationCodec;
	let value: TimelineAnimationDescriptor["value"];
	switch (param.type) {
		case "number":
			codec = "scalar-number-v1";
			value = {
				type: "number",
				defaultValue: param.default,
				step: param.step,
				...(precision === "continuous" ? { precision } : {}),
				...(param.min !== undefined ? { min: param.min } : {}),
				...(param.max !== undefined ? { max: param.max } : {}),
			};
			break;
		case "boolean":
			codec = "discrete-boolean-v1";
			value = { type: "boolean", defaultValue: param.default };
			break;
		case "select":
			codec = "discrete-string-v1";
			value = {
				type: "select",
				defaultValue: param.default,
				options: param.options.map(({ value: option }) => option),
			};
			break;
		case "color":
			if (layout.kind !== "composite") return null;
			codec = "linear-rgba-v1";
			value = { type: "color", defaultValue: param.default };
			break;
		case "text":
		case "font":
		case "file":
			codec = "discrete-string-v1";
			value = { type: param.type, defaultValue: param.default };
			break;
	}
	return { version: 1, target, codec, value };
}
