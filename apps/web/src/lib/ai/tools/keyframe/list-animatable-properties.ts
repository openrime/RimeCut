import type { AgentTool } from "rimeagent";
import { getElementParams } from "@/lib/params/registry";
import type { ParamDefinition } from "@/lib/params";
import { effectsRegistry, registerDefaultEffects } from "@/lib/effects";
import { masksRegistry } from "@/lib/masks";
import { getGraphicDefinition } from "@/lib/graphics";
import {
	getMaskNumberParamDefinition,
	buildMaskParamPath,
	getMaskPointParams,
} from "@/lib/animation/mask-param-channel";
import {
	isMaskableElement,
	isRetimableElement,
	isVisualElement,
	type TimelineElement,
} from "@/lib/timeline";
import { resolveAnimationTarget } from "@/lib/timeline/animation-targets";
import { MIN_RETIME_RATE, MAX_RETIME_RATE } from "@/lib/retime/rate";
import { RETIME_SPEED_PATH } from "@/lib/animation/retime-channel";
import { READ_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function animatableProperties(element: TimelineElement) {
	const candidates: {
		path: string;
		targetId: string;
		param: ParamDefinition;
		mask?: boolean;
	}[] = getElementParams({ element }).map((param) => ({
		path: param.key,
		targetId: element.id,
		param,
	}));
	if (element.type === "graphic") {
		for (const param of getGraphicDefinition({
			definitionId: element.definitionId,
		}).params) {
			candidates.push({
				path: `params.${param.key}`,
				targetId: element.id,
				param,
			});
		}
	}
	if (isVisualElement(element) && element.effects?.length) {
		registerDefaultEffects();
		for (const effect of element.effects) {
			for (const param of effectsRegistry.get(effect.type).params) {
				candidates.push({
					path: `effects.${effect.id}.params.${param.key}`,
					targetId: effect.id,
					param,
				});
			}
		}
	}
	if (isMaskableElement(element)) {
		for (const mask of element.masks ?? []) {
			for (const candidate of [
				...masksRegistry.get(mask.type).params,
				...getMaskPointParams(mask),
			]) {
				const param = getMaskNumberParamDefinition({
					mask,
					paramKey: candidate.key,
				});
				if (param)
					candidates.push({
						path: buildMaskParamPath({ maskId: mask.id, paramKey: param.key }),
						targetId: mask.id,
						param,
						mask: true,
					});
			}
		}
	}
	const properties = candidates.flatMap(({ path, targetId, param, mask }) => {
		const descriptor = resolveAnimationTarget({ element, path });
		if (!descriptor) return [];
		const position =
			path === "transform.positionX" || path === "transform.positionY";
		return [
			{
				targetId,
				propertyPath: path,
				type: param.type,
				label: param.label,
				baseValue: descriptor.getBaseValue(),
				defaultInterpolation: descriptor.defaultInterpolation,
				components:
					descriptor.channelLayout.kind === "leaf"
						? [descriptor.channelLayout.component]
						: descriptor.channelLayout.components,
				numericRanges: descriptor.numericRanges,
				...(position
					? {
							unit: "pixels",
							coordinateSystem: "center0",
							description: "Canvas-center pixel offset; 0 is centered.",
						}
					: {
							description:
								param.type === "color"
									? "CSS color string; scalar components use linear RGBA."
									: mask
										? "Native mask units, not inspector display-scaled values; use numericRanges."
										: "Native parameter units; use numericRanges.",
						}),
				...(param.type === "number"
					? {
							displayMultiplier: param.displayMultiplier ?? 1,
							displayUnit: param.unit,
						}
					: {}),
			},
		];
	});
	if (isRetimableElement(element)) {
		properties.push({
			targetId: element.id,
			propertyPath: RETIME_SPEED_PATH,
			type: "number",
			label: "Retime speed",
			baseValue:
				element.retime?.mode === "curve" ? null : (element.retime?.rate ?? 1),
			defaultInterpolation: "linear",
			components: [
				{ key: "value", valueKind: "scalar", defaultInterpolation: "linear" },
			],
			numericRanges: { value: { min: MIN_RETIME_RATE, max: MAX_RETIME_RATE } },
			description:
				"Playback rate multiplier; key and handle times use local seconds, translated to the existing source-domain speed curve. Speed edits may change duration and projected key times.",
		});
	}
	return properties;
}
export function createListAnimatablePropertiesTool(
	ctx: ToolContext,
): AgentTool {
	return {
		name: "list_animatable_properties",
		annotations: READ_ANNOTATIONS,
		description:
			"Discover this element's valid animatable paths, target IDs, native-unit descriptions, scalar components, ranges and base values. Includes existing masks/effects and special retime.speed; excludes unavailable or non-keyframable properties.",
		parameters: {
			type: "object",
			properties: { elementId: { type: "string" } },
			required: ["elementId"],
		},
		async execute(args) {
			const resolved =
				typeof args.elementId === "string"
					? ctx.resolve.element(args.elementId)
					: null;
			if (!resolved) return { success: false, message: "Element not found." };
			const properties = animatableProperties(resolved.element);
			return {
				success: true,
				message: `${properties.length} animatable properties.`,
				data: { elementId: resolved.element.id, properties },
			};
		},
	};
}
