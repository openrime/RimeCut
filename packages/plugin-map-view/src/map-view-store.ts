import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { BasemapId } from "./types";
import { DEFAULT_BASEMAP_ID } from "./basemap-catalog";

/**
 * Persistent map view preferences. Scope: only settings the user wants
 * remembered across sessions — active basemap and follow-playhead mode.
 * Transient map state (center / zoom / bearing) is not persisted: it's
 * recomputed by `fitBounds` every time a clip is selected, so persisting
 * would fight the natural per-clip re-anchor.
 *
 * Storage key is namespaced `rimecut:map-view` so it never collides with
 * host-owned zustand persist keys (`preview-store`, `panel-store` etc.).
 */
/**
 * PDOP threshold options. Semantic:
 *   - `off`   = accept every sample regardless of DOP.
 *   - `auto`  = derive the threshold from the clip's average PDOP
 *               among 3D-fix samples (mirrors gfplayer's
 *               `getValidDopThreshold`). Default.
 *   - `0.5`   = laboratory-grade (RTK / clear sky).
 *   - `2`     = precision-survey quality.
 *   - `5`     = driving quality.
 *   - `10`    = permissive; only reject clearly degraded fixes.
 *
 * The filter drives the polyline's visual quality ONLY — the current-
 * position marker always indexes the unfiltered raw projection so
 * seek/scrub stays synced through garbage regions.
 */
export type DopThreshold = "off" | "auto" | 0.5 | 2 | 5 | 10;

interface MapViewState {
	basemapId: BasemapId;
	followPlayhead: boolean;
	showHeading: boolean;
	maxDop: DopThreshold;
	setBasemap: (id: BasemapId) => void;
	setFollowPlayhead: (b: boolean) => void;
	setShowHeading: (b: boolean) => void;
	setMaxDop: (v: DopThreshold) => void;
}

export const useMapViewStore = create<MapViewState>()(
	persist(
		(set) => ({
			basemapId: DEFAULT_BASEMAP_ID,
			followPlayhead: true,
			showHeading: true,
			maxDop: "auto",
			setBasemap: (id) => set({ basemapId: id }),
			setFollowPlayhead: (b) => set({ followPlayhead: b }),
			setShowHeading: (b) => set({ showHeading: b }),
			setMaxDop: (v) => set({ maxDop: v }),
		}),
		{
			name: "rimecut:map-view",
			// v2 (2026-07-10): default `maxDop` changed from a fixed
			// ceiling to `"auto"` (derived per-clip average PDOP). The
			// migration wipes any user-stored numeric ceiling so first
			// mount after upgrade shows the new default; users who then
			// pick a specific ceiling still see it persist.
			version: 2,
			migrate: (persisted: unknown, version: number) => {
				if (version < 2 && persisted && typeof persisted === "object") {
					const next = { ...(persisted as Record<string, unknown>) };
					next.maxDop = "auto";
					return next;
				}
				return persisted;
			},
			partialize: (state) => ({
				basemapId: state.basemapId,
				followPlayhead: state.followPlayhead,
				showHeading: state.showHeading,
				maxDop: state.maxDop,
			}),
		},
	),
);
