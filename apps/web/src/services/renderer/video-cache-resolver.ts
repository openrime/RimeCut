import type { DecodedFrame, MediaSource } from "@rimecut/api";
import type { MediaAsset } from "@/lib/media/types";
import { videoCache as webVideoCache } from "../video-cache/service";

export type RendererFrameRequest = {
	mediaId: string;
	source: MediaSource;
	time: number;
	instanceKey?: string;
	analysisLuma?: boolean;
};

export function needsPanoramaAnalysisLuma(
	asset: MediaAsset,
	stitchMode: unknown,
): boolean {
	return (
		asset.panoramic?.needsStitching === true &&
		(stitchMode === "opflow" ||
			stitchMode === "opflow-fusion" ||
			stitchMode === "nn-features")
	);
}

/** Pending native preview pixels use the same geometry as decoded samples. */
export type RendererVideoFrame =
	| DecodedFrame
	| {
			readonly kind: "placeholder";
			readonly source: CanvasImageSource;
			readonly width: number;
			readonly height: number;
			readonly timestamp: number;
	  };

/** Consumer contract for scene preparation, surface teardown and freeze capture. */
export interface RendererVideoCache {
	getFrameAt(request: RendererFrameRequest): Promise<RendererVideoFrame | null>;
	getNextNativePreviewPair?(
		mediaId: string,
		instanceKey: string,
		frontPtsUs: number,
		orderedPlayback?: AbortSignal,
	): Promise<{ front: DecodedFrame; rear: DecodedFrame } | undefined>;
	getExactFrameAt(
		request: RendererFrameRequest & { videoTrack?: 0 | 1 },
	): Promise<RendererVideoFrame | null>;
	releaseSourceOwner(owner: string): void | Promise<void>;
	hasSecondaryTrack(mediaId: string, instanceKey?: string): boolean;
}

let activeCache: RendererVideoCache | null = null;

export function setRendererVideoCache(cache: RendererVideoCache | null): void {
	activeCache = cache;
}

export function getRendererVideoCache(): RendererVideoCache {
	return activeCache ?? webVideoCache;
}
