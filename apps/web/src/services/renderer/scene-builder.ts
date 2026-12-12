import type { RenderFrameContext } from "@rimecut/api/plugin";
import type { SceneTracks } from "@/lib/timeline/types";
import type { MediaAsset } from "@/lib/media/types";
import type { TBackground, TCanvasSize } from "@/lib/project/types";
import { RootNode } from "./nodes/root-node";

export type FrameContribution = (
	context: RenderFrameContext,
) => Record<string, unknown>;

export type PanoramaPreviewOverrides = ReadonlyMap<
	string,
	Partial<Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>>
>;

export type BuildSceneParams = {
	canvasSize: TCanvasSize;
	tracks: SceneTracks;
	mediaAssets: readonly MediaAsset[];
	duration: number;
	background: TBackground;
	projectId?: string;
	isPreview?: boolean;
	frameContributions?: readonly FrameContribution[];
	panoramaPreviewOverrides?: PanoramaPreviewOverrides;
};

/** Retain authored inputs; Rust evaluates the requested tick when a frame is prepared. */
export function buildScene({
	tracks,
	mediaAssets,
	duration,
	background,
	projectId,
	isPreview = false,
	frameContributions,
	panoramaPreviewOverrides,
}: BuildSceneParams): RootNode {
	return new RootNode({
		duration,
		scenePayload: { tracks },
		mediaAssets,
		background,
		projectId,
		isPreview,
		frameContributions,
		panoramaPreviewOverrides,
	});
}
