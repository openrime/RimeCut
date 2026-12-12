import type {
	TimelineBatchOperation,
	TimelinePortableEffect,
} from "@rimecut/api/headless";
import { isVisualElement } from "@/lib/timeline";
import type { SceneTracks, VisualElement } from "@/lib/timeline";
import type { ParameterElementUpdate } from "./parameter-intent";

export function effectTargets(
	tracks: SceneTracks,
	trackId: string,
	elementId: string,
): VisualElement[] {
	const matches =
		[...tracks.overlay, tracks.main, ...tracks.audio]
			.find((track) => track.id === trackId)
			?.elements.filter((element) => element.id === elementId) ?? [];
	return matches.every(isVisualElement) ? matches : [];
}

export function isEffectOnlyUpdate(update: ParameterElementUpdate): boolean {
	const keys = Object.keys(update.patch);
	return keys.length > 0 && keys.every((key) => key === "effects");
}

/** Property previews supply complete lists; only the effects field crosses this seam. */
export function effectListOperations(
	tracks: SceneTracks,
	updates: readonly ParameterElementUpdate[],
): TimelineBatchOperation[] {
	const operations = new Map<string, TimelineBatchOperation>();
	for (const { trackId, elementId, patch } of updates) {
		if (effectTargets(tracks, trackId, elementId).length === 0) continue;
		operations.set(`${trackId}\u0000${elementId}`, {
			kind: "timeline.edit-effect",
			payload: {
				payloadVersion: 1,
				elementId,
				sourceTrackId: trackId,
				action: "replace-list",
				// Keep opaque effect metadata intact; the canonical executor validates it.
				effects: structuredClone(
					(patch as Partial<VisualElement>).effects,
				) as TimelinePortableEffect[],
			},
		});
	}
	return [...operations.values()];
}
