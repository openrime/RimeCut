import type { TrackingFrameResult } from "@rimecut/tracking-contract";
import type { DirectTrackingPose } from "@rimecut/provider-panorama-direct";

/**
 * Non-reactive per-marker tracking history for bake.
 *
 * The reactive store keeps only the latest result per marker (see
 * `tracking-store.ts`); accumulating full history there re-rendered the
 * overlay every inference tick and copied an ever-growing array. Bake needs
 * the full sequence, so it lives here, outside any React subscription.
 *
 * Results are stored in stabilized ("forced") tracking coordinates — the
 * same space the overlay draws in. The per-frame panorama pose captured at
 * inference time is stored alongside, so bake can re-index each entry into
 * the raw (unstabilized) world when stabilization is active.
 */
export interface TrackingHistoryEntry {
	readonly result: TrackingFrameResult;
	/** Pose of the forced-ERP tracking leg this result was measured on; `null` for non-panoramic media. */
	readonly pose: DirectTrackingPose | null;
}

/**
 * Storage key for a marker/region result. Marker and region ids are
 * element-local labels ("Region 1", "Point 2") that repeat across elements
 * and projects, while both this history map and the reactive tracking store
 * live at module scope for the whole page session. Prefixing the owning
 * element's id (a UUID) keeps results from one element being rendered as
 * another's — the cross-project contamination bug.
 */
export function trackingResultKey(elementId: string, targetId: string): string {
	return `${elementId}::${targetId}`;
}

const historyByMarker = new Map<string, TrackingHistoryEntry[]>();

export function appendTrackingHistory(
	elementId: string,
	markerId: string,
	result: TrackingFrameResult,
	options?: { pose?: DirectTrackingPose | null },
): void {
	const key = trackingResultKey(elementId, markerId);
	let arr = historyByMarker.get(key);
	if (!arr) {
		arr = [];
		historyByMarker.set(key, arr);
	}
	arr.push({ result, pose: options?.pose ?? null });
}

export function removeTrackingHistory(
	elementId: string,
	markerId: string,
): void {
	historyByMarker.delete(trackingResultKey(elementId, markerId));
}

/** Drop every history entry for one element (element deleted). */
export function removeElementTrackingHistory(elementId: string): void {
	const prefix = trackingResultKey(elementId, "");
	for (const key of historyByMarker.keys()) {
		if (key.startsWith(prefix)) historyByMarker.delete(key);
	}
}

/** Snapshot for bake: only the requested markers, as a plain record keyed
 * by the plain marker id (the caller already scopes by element). */
export function snapshotTrackingHistory(
	elementId: string,
	markerIds: readonly string[],
): Record<string, TrackingHistoryEntry[]> {
	const out: Record<string, TrackingHistoryEntry[]> = {};
	for (const id of markerIds) {
		const arr = historyByMarker.get(trackingResultKey(elementId, id));
		if (arr && arr.length > 0) out[id] = arr;
	}
	return out;
}
