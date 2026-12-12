import { BaseNode } from "./base-node";
import type { Effect, EffectPass } from "@/lib/effects/types";
import type { Mask } from "@/lib/masks/types";
import type { BlendMode, Transform } from "@/lib/rendering";
import type { RetimeConfig, VisualElement } from "@/lib/timeline";
import type { ParamValues } from "@/lib/params";

export interface VisualNodeParams {
	elementId?: string;
	duration: number;
	timeOffset: number;
	/** Original element start, before incoming-transition preroll. */
	animationTimeOffset?: number;
	trimStart: number;
	trimEnd: number;
	retime?: RetimeConfig;
	transform: Transform;
	animations?: VisualElement["animations"];
	opacity: number;
	blendMode?: BlendMode;
	effects?: Effect[];
	masks?: Mask[];
}

export interface ResolvedVisualNodeState {
	localTime: number;
	transform: Transform;
	opacity: number;
	maskParams?: Readonly<Record<string, ParamValues>>;
	effectPasses: EffectPass[][];
}

export type ResolvedVisualSource =
	| { readonly kind: "video-frame"; readonly source: VideoFrame }
	| { readonly kind: "external"; readonly source: CanvasImageSource }
	| { readonly kind: "native-texture"; readonly textureId: string }
	| { readonly kind: "placeholder"; readonly source: CanvasImageSource };

export interface ResolvedVisualSourceNodeState extends ResolvedVisualNodeState {
	source: ResolvedVisualSource;
	sourceWidth: number;
	sourceHeight: number;
	sourceHash?: string;
}

export abstract class VisualNode<
	Params extends VisualNodeParams = VisualNodeParams,
	Resolved extends ResolvedVisualNodeState = ResolvedVisualNodeState,
> extends BaseNode<Params, Resolved> {}
