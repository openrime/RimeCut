import {
	VisualNode,
	type ResolvedVisualSourceNodeState,
	type VisualNodeParams,
} from "./visual-node";
import type { EffectPass } from "@/lib/effects/types";
import type { MediaSource } from "@rimecut/api";

export interface VideoNodeParams extends VisualNodeParams {
	source: MediaSource;
	mediaId: string;
	/** Container-level rotation in degrees (0, 90, 180, 270). WebCodecs doesn't apply this. */
	sourceRotation?: number;
	preTransformPasses?: EffectPass[];
	preTransformPassResolver?: (ctx: {
		localTime: number;
		elementLocalTime: number;
		instanceKey: string;
		sourceTextureId: string;
		sourcePtsUs: number;
		sourceWidth: number;
		sourceHeight: number;
		/** Exact decode is required for export/capture; preview may be approximate. */
		exact: boolean;
	}) => EffectPass[];
}

export class VideoNode extends VisualNode<
	VideoNodeParams,
	ResolvedVisualSourceNodeState
> {}
