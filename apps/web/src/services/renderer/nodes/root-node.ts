import type { SceneTracks } from "@/lib/timeline/types";
import type { MediaAsset } from "@/lib/media/types";
import type { TBackground } from "@/lib/project/types";
import type {
	FrameContribution,
	PanoramaPreviewOverrides,
} from "../scene-builder";

export type RootNodeParams = {
	duration: number;
	scenePayload: { tracks: SceneTracks };
	mediaAssets: readonly MediaAsset[];
	background: TBackground;
	projectId?: string;
	isPreview: boolean;
	frameContributions?: readonly FrameContribution[];
	panoramaPreviewOverrides?: PanoramaPreviewOverrides;
};

/** Immutable host inputs, not a second render graph or domain evaluator. */
export class RootNode {
	constructor(readonly params: RootNodeParams) {}

	get duration(): number {
		return this.params.duration;
	}
}
