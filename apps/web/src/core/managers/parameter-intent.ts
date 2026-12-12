import type { SceneTracks, TimelineElement } from "@/lib/timeline";
import type {
	TimelineBatchOperation,
	TimelineParamValue,
} from "@rimecut/api/headless";

export interface ParameterElementUpdate {
	readonly trackId: string;
	readonly elementId: string;
	readonly patch: Partial<TimelineElement>;
}

/** Distinguish migrated scalar params from other domain intents without falling back after rejection. */
export function isParameterOnlyUpdate(update: ParameterElementUpdate): boolean {
	return Object.keys(update.patch).every((key) => key === "params");
}

/** Old property patches replace the complete params object; track identity is an explicit guard. */
export function buildParameterOperations(
	tracks: SceneTracks,
	updates: readonly ParameterElementUpdate[],
	mode: "replace" | "merge" = "replace",
): TimelineBatchOperation[] {
	const allTracks = [...tracks.overlay, tracks.main, ...tracks.audio];
	const byReference = new Map<
		string,
		{
			trackId: string;
			elementId: string;
			params: Record<string, TimelineParamValue | null>;
		}
	>();
	for (const { trackId, elementId, patch } of updates) {
		if (Object.keys(patch).length === 0) continue;
		const track = allTracks.find((entry) => entry.id === trackId);
		if (!track?.elements.some((entry) => entry.id === elementId)) continue;
		const params = patch.params;
		if (!params || Object.getPrototypeOf(params) !== Object.prototype)
			throw new Error("Parameter replacement requires a plain params object");
		for (const value of Object.values(params)) {
			if (
				typeof value !== "string" &&
				typeof value !== "boolean" &&
				!(typeof value === "number" && Number.isFinite(value))
			)
				throw new Error(
					"Parameter values must be finite numbers, strings or booleans",
				);
		}
		byReference.set(`${trackId}\u0000${elementId}`, {
			trackId,
			elementId,
			params: structuredClone(params),
		});
	}
	return [...byReference.values()].map(({ trackId, elementId, params }) => ({
		kind: "timeline.set-params",
		payload: {
			payloadVersion: 1,
			elementId,
			sourceTrackId: trackId,
			mode,
			params,
		},
	}));
}
