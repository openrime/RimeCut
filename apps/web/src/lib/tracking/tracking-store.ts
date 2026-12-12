import { create } from "zustand";
import type { TrackingFrameResult } from "@rimecut/tracking-contract";
import { trackingResultKey } from "./tracking-history";

interface TrackingState {
	isTracking: boolean;
	/** Latest result per element-scoped marker/region key — the only reactive surface. */
	latestByMarker: Record<string, TrackingFrameResult>;

	setTracking: (active: boolean) => void;
	setLatestResult: (
		elementId: string,
		markerId: string,
		result: TrackingFrameResult,
	) => void;
	/** Remove a single marker's results (e.g. on tracking loss) */
	removeResults: (elementId: string, markerId: string) => void;
	/** Remove every marker's results for one element (e.g. element deleted). */
	removeElementResults: (elementId: string) => void;
}

export const useTrackingStore = create<TrackingState>()((set) => ({
	isTracking: false,
	latestByMarker: {},

	setTracking: (active) => set({ isTracking: active }),
	setLatestResult: (elementId, markerId, result) =>
		set((s) => {
			const key = trackingResultKey(elementId, markerId);
			return { latestByMarker: { ...s.latestByMarker, [key]: result } };
		}),
	removeResults: (elementId, markerId) =>
		set((s) => {
			const key = trackingResultKey(elementId, markerId);
			const { [key]: _, ...rest } = s.latestByMarker;
			return { latestByMarker: rest };
		}),
	removeElementResults: (elementId) =>
		set((s) => {
			const prefix = `${trackingResultKey(elementId, "")}`;
			const rest: Record<string, TrackingFrameResult> = {};
			for (const [key, value] of Object.entries(s.latestByMarker)) {
				if (!key.startsWith(prefix)) rest[key] = value;
			}
			return { latestByMarker: rest };
		}),
}));
