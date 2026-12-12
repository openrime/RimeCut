import { BaseNode } from "./base-node";
import type { TScene } from "@/lib/timeline/types";
import type { Transform } from "@/lib/rendering";
import type { ElementAnimations } from "@/lib/animation/types";
import type { EffectPass } from "@/lib/effects/types";
import type { MediaAsset } from "@/lib/media/types";

export interface TemplateClipNodeParams {
	elementId: string;
	templateScene: TScene;
	textOverrides: Record<string, string>;
	mediaOverrides: Record<string, string>;
	mediaTrimStartOverrides: Record<string, number>;
	mediaAssets: MediaAsset[];
	duration: number;
	timeOffset: number;
	trimStart: number;
	trimEnd: number;
	transform: Transform;
	animations?: ElementAnimations;
	opacity: number;
}

export interface ResolvedTemplateClipNodeState {
	localTime: number;
	transform: Transform;
	opacity: number;
	source: OffscreenCanvas | HTMLCanvasElement;
	sourceWidth: number;
	sourceHeight: number;
	effectPasses: EffectPass[][];
}

export class TemplateClipNode extends BaseNode<
	TemplateClipNodeParams,
	ResolvedTemplateClipNodeState
> {}
