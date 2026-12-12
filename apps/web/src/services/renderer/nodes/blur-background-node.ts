import type { EffectPass } from "@/lib/effects/types";
import type { RetimeConfig } from "@/lib/timeline";
import { BaseNode } from "./base-node";
import type { MediaSource } from "@rimecut/api";
import type { ResolvedVisualSource } from "./visual-node";

type BlurBackgroundNodeBaseParams = {
	mediaId: string;
	/**
	 * Timeline element id (unique per clip instance). Threaded to VideoCache
	 * as `instanceKey` so the blur background shares the main VideoNode's
	 * per-clip-instance decoder session instead of forcing a second
	 * "default" pipeline for the same mediaId.
	 */
	elementId: string;
	duration: number;
	timeOffset: number;
	trimStart: number;
	trimEnd: number;
	retime?: RetimeConfig;
	blurIntensity: number;
};

export type BlurBackgroundNodeParams = BlurBackgroundNodeBaseParams &
	(
		| { mediaType: "video"; source: MediaSource }
		| { mediaType: "image"; url: string }
	);

export type BackdropSource = {
	source: ResolvedVisualSource;
	width: number;
	height: number;
};

export interface ResolvedBlurBackgroundNodeState {
	backdropSource: BackdropSource;
	passes: EffectPass[];
}

export class BlurBackgroundNode extends BaseNode<
	BlurBackgroundNodeParams,
	ResolvedBlurBackgroundNodeState
> {}
