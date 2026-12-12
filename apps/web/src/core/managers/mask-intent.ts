import type {
	TimelineBatchOperation,
	TimelineEditCommand,
	TimelineMaskJson,
	TimelinePortableMask,
} from "@rimecut/api/headless";
import { isMaskableElement } from "@/lib/timeline";
import type { MaskableElement, SceneTracks } from "@/lib/timeline";
import type { Mask } from "@/lib/masks/types";
import type { MediaTime } from "@/lib/wasm";
import type { ParameterElementUpdate } from "./parameter-intent";

export type MaskCommand = Extract<
	TimelineEditCommand,
	{ kind: "timeline.edit-mask" }
>;
export type MaskParamPatch =
	| Partial<Mask["params"]>
	| Readonly<Record<string, TimelineMaskJson>>;
export type MaskParamsIntent = {
	maskId: string;
	params: MaskParamPatch;
	localTime: MediaTime;
	keyframeIds: Record<string, string>;
};

export function maskTargets(
	tracks: SceneTracks,
	trackId: string,
	elementId: string,
): MaskableElement[] {
	const matches =
		[...tracks.overlay, tracks.main, ...tracks.audio]
			.find((track) => track.id === trackId)
			?.elements.filter((element) => element.id === elementId) ?? [];
	return matches.every(isMaskableElement) ? matches : [];
}

export function hasMaskActionTarget(
	tracks: SceneTracks,
	payload: MaskCommand["payload"],
): boolean {
	const targets = maskTargets(tracks, payload.sourceTrackId, payload.elementId);
	if (targets.length === 0) return false;
	if (!("maskId" in payload)) return true;
	const masks = targets.flatMap(
		(element) =>
			element.masks?.filter((mask) => mask.id === payload.maskId) ?? [],
	);
	if (payload.action === "delete-points")
		return masks.some(
			(mask) =>
				mask.type === "freeform" &&
				mask.params.path.some((point) => payload.pointIds.includes(point.id)),
		);
	if (payload.action === "insert-point" || payload.action === "append-point")
		return masks.some((mask) => mask.type === "freeform");
	return masks.length > 0;
}
export function isMaskOnlyUpdate(update: ParameterElementUpdate): boolean {
	const keys = Object.keys(update.patch);
	return keys.length > 0 && keys.every((key) => key === "masks");
}

export function maskListOperations(
	tracks: SceneTracks,
	updates: readonly ParameterElementUpdate[],
): TimelineBatchOperation[] {
	const operations = new Map<string, TimelineBatchOperation>();
	for (const { trackId, elementId, patch } of updates) {
		if (maskTargets(tracks, trackId, elementId).length === 0) continue;
		operations.set(`${trackId}\u0000${elementId}`, {
			kind: "timeline.edit-mask",
			payload: {
				payloadVersion: 1,
				elementId,
				sourceTrackId: trackId,
				action: "replace-list",
				masks: structuredClone(
					(patch as Partial<MaskableElement>).masks,
				) as unknown as TimelinePortableMask[],
			},
		});
	}
	return [...operations.values()];
}
