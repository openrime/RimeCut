"use client";

import { useMapViewStore } from "../map-view-store";
import { BASEMAP_CATALOG, BASEMAP_ORDER } from "../basemap-catalog";
import { useMapViewT } from "../use-map-view-t";

/**
 * Compact `<select>` for basemap switching. Uses a bare HTML select (not
 * the host UI's Radix wrapper) because the picker lives inside the
 * plugin's own component tree, which is not guaranteed to be nested
 * inside `PluginHostProvider` at every render path — a native select
 * needs no context and matches the compact "toolbar" density of a
 * property-panel section header.
 */
export function BasemapPicker() {
	const t = useMapViewT();
	const basemapId = useMapViewStore((s) => s.basemapId);
	const setBasemap = useMapViewStore((s) => s.setBasemap);

	return (
		<select
			value={basemapId}
			onChange={(e) => setBasemap(e.target.value as typeof basemapId)}
			className="bg-background text-foreground border-input focus-visible:ring-ring rounded-sm border px-1.5 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-1"
			aria-label={t("plugin.map-view.basemap.aria_label")}
			data-testid="map-view-basemap-picker"
		>
			{BASEMAP_ORDER.map((id) => (
				<option key={id} value={id}>
					{BASEMAP_CATALOG[id]!.label}
				</option>
			))}
		</select>
	);
}
