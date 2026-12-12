import { MAX_FEATHER } from "@/lib/masks/feather";
import type { ParamDefinition } from "@/lib/params";
import type {
	BaseMaskParams,
	Mask,
	MaskDefaultContext,
	MaskDefinition,
	MaskInteractionResult,
	MaskSnapArgs,
	MaskSnapResult,
	MaskType,
} from "@/lib/masks/types";
import type { HugeiconsIconProps } from "@hugeicons/react";
import { DefinitionRegistry } from "@/lib/registry";

export type MaskIconProps = {
	icon: HugeiconsIconProps["icon"];
	strokeWidth?: number;
};

const BASE_MASK_PARAM_DEFINITIONS: ParamDefinition<
	keyof BaseMaskParams & string
>[] = [
	{
		key: "feather",
		label: "mask.feather",
		type: "number",
		default: 0,
		min: 0,
		max: MAX_FEATHER,
		step: 1,
		unit: "percent",
	},
	{
		key: "strokeWidth",
		label: "mask.stroke_width",
		type: "number",
		default: 0,
		min: 0,
		max: 100,
		step: 1,
	},
	{
		key: "strokeColor",
		label: "mask.stroke_color",
		type: "color",
		default: "#ffffff",
	},
];

export interface RegisteredMaskDefinition {
	type: MaskType;
	name: string;
	features: MaskDefinition<BaseMaskParams>["features"];
	params: ParamDefinition<string>[];
	renderer: MaskDefinition<BaseMaskParams>["renderer"];
	supportsStroke: boolean;
	interaction: {
		getInteraction(args: {
			params: BaseMaskParams;
			bounds: Parameters<
				MaskDefinition<BaseMaskParams>["interaction"]["getInteraction"]
			>[0]["bounds"];
			displayScale: number;
			scaleX: number;
			scaleY: number;
		}): MaskInteractionResult;
		snap?(args: MaskSnapArgs<BaseMaskParams>): MaskSnapResult<BaseMaskParams>;
	};
	isActive?: (params: BaseMaskParams) => boolean;
	buildDefault(context: MaskDefaultContext): Omit<Mask, "id">;
	computeParamUpdate(
		args: Parameters<MaskDefinition<BaseMaskParams>["computeParamUpdate"]>[0],
	): Partial<BaseMaskParams>;
	icon: MaskIconProps;
}

export class MasksRegistry extends DefinitionRegistry<
	MaskType,
	RegisteredMaskDefinition
> {
	constructor() {
		super("mask");
	}

	registerMask<TParams extends BaseMaskParams>({
		definition,
		icon,
	}: {
		definition: MaskDefinition<TParams>;
		icon: MaskIconProps;
	}): void {
		const baseParams =
			definition.baseParamMode === "feather"
				? BASE_MASK_PARAM_DEFINITIONS.filter((param) => param.key === "feather")
				: BASE_MASK_PARAM_DEFINITIONS;
		const definitionParams = [...definition.params, ...baseParams];
		const params =
			definition.keyframable === false
				? definitionParams.map((param) =>
						param.type === "number" ? { ...param, keyframable: false } : param,
					)
				: definitionParams;
		const withBaseParams: RegisteredMaskDefinition = {
			type: definition.type,
			name: definition.name,
			features: definition.features,
			params,
			renderer: definition.renderer,
			supportsStroke: definition.baseParamMode !== "feather",
			interaction: {
				getInteraction(args) {
					return definition.interaction.getInteraction(args as never);
				},
				snap: definition.interaction.snap
					? (args) => definition.interaction.snap?.(args as never) as never
					: undefined,
			},
			isActive: definition.isActive
				? (params) => definition.isActive?.(params as TParams) ?? true
				: undefined,
			buildDefault(context) {
				return definition.buildDefault(context);
			},
			computeParamUpdate(args) {
				return definition.computeParamUpdate(args as never);
			},
			icon,
		};
		this.register(definition.type, withBaseParams);
	}
}

export const masksRegistry = new MasksRegistry();
