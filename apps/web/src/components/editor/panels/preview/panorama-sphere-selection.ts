import type { MediaSource } from "@rimecut/api";
import { resolvePanoramicMetadata } from "@rimecut/plugin-panorama/runtime";
import type { MediaAsset } from "@/lib/media/types";
import type {
	ElementRef,
	TimelineElement,
	TimelineTrack,
	TransitionRef,
} from "@/lib/timeline/types";

export interface SelectedTimelineClip {
	readonly track: TimelineTrack;
	readonly element: TimelineElement;
}

export interface PanoramaSphereSelection {
	readonly selectedClip: SelectedTimelineClip | undefined;
	readonly erpSource: MediaSource | undefined;
	readonly sphereAsset: MediaAsset | undefined;
	readonly sphereSelectionKey: string | null;
}

export function resolvePanoramaSphereSelection({
	projectId,
	sceneId,
	selectedElements,
	selectedTransition,
	resolveSelectedClip,
	mediaAssets,
	verifiedErp,
}: {
	projectId: string;
	sceneId: string;
	selectedElements: readonly ElementRef[];
	selectedTransition: TransitionRef | null;
	resolveSelectedClip: (
		elements: ElementRef[],
	) => SelectedTimelineClip | undefined;
	mediaAssets: readonly MediaAsset[];
	verifiedErp: MediaSource | undefined;
}): PanoramaSphereSelection {
	const selectedClip =
		selectedElements.length === 1 && !selectedTransition
			? resolveSelectedClip([...selectedElements])
			: undefined;
	const clip = selectedClip?.element;
	const selectedAsset =
		clip?.type === "video"
			? mediaAssets.find((asset) => asset.id === clip.mediaId)
			: undefined;
	const projection =
		selectedAsset && resolvePanoramicMetadata(selectedAsset)?.projection;
	const erpSource =
		projection === "equirectangular" ? selectedAsset?.source : undefined;
	const sphereAsset =
		projection === "fisheye" || (erpSource && erpSource === verifiedErp)
			? selectedAsset
			: undefined;
	const sphereSelectionKey =
		selectedClip && sphereAsset
			? JSON.stringify([
					projectId,
					sceneId,
					selectedClip.track.id,
					selectedClip.element.id,
					sphereAsset.id,
				])
			: null;
	return {
		selectedClip,
		erpSource,
		sphereAsset,
		sphereSelectionKey,
	};
}
