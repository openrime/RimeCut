import type { ElementAnimations } from "@/lib/animation/types";
import type { EffectPass } from "@/lib/effects/types";
import type { Mask } from "@/lib/masks/types";
import type { ParamValues } from "@/lib/params";
import { BaseNode } from "./base-node";

export type EffectLayerNodeParams = {
	elementId?: string;
	effectType: string;
	effectParams: ParamValues;
	timeOffset: number;
	duration: number;
	masks?: Mask[];
	animations?: ElementAnimations;
};

export type ResolvedEffectLayerNodeState = {
	localTime: number;
	maskParams?: Readonly<Record<string, ParamValues>>;
	passes: EffectPass[];
};

export class EffectLayerNode extends BaseNode<
	EffectLayerNodeParams,
	ResolvedEffectLayerNodeState
> {}
