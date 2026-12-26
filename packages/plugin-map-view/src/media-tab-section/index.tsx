"use client";

import { lazy, Suspense } from "react";
import type { PropertyTabContext } from "@rimecut/api/react";
import type { GpsMetadata } from "../types";
import { isDegenerateBbox } from "../track-projection";
import { useIsMobile } from "../use-is-mobile";
import { useMapViewT } from "../use-map-view-t";
import { BasemapPicker } from "./basemap-picker";
import { HeadingToggle } from "./heading-toggle";
import { DopPicker } from "./dop-picker";

/**
 * Lazy MapLibre view. The `maplibre-gl` bundle is ~200 KB gzip and only
 * useful for clips that have GPS — deferring the chunk keeps the editor
 * cold-start unaffected for the majority of imports (see design §4.3).
 */
const MapLibreView = lazy(() => import("./maplibre-view"));

/**
 * Shell for the map view rendered inside the right property rail.
 *
 * Gating (top-down; short-circuit on the first miss so a non-GPS clip
 * costs one property read and returns null):
 *
 *   1. `ctx.elementType !== "video"` — belt-and-suspenders; the plugin
 *      index's `render()` already filters, but keeping the check here
 *      lets this component be dropped into another slot without cascading
 *      breakage.
 *   2. `useIsMobile()` — Phase 1 does not render on narrow layouts
 *      (design §7.4). Client-only hook, SSR yields desktop.
 *   3. `mediaAsset.gps.hasGps` — the invisibility contract: without
 *      recorded GPS, the map disappears entirely (no error, no skeleton,
 *      no whitespace).
 *
 * Once past the gates, the Suspense boundary reveals a compact skeleton
 * while `maplibre-gl` streams in. The host keys the map by asset so changing media replaces its map.
 */
export function MediaTabSection({ ctx }: { ctx: PropertyTabContext }) {
	const t = useMapViewT();
	const isMobile = useIsMobile();
	if (ctx.elementType !== "video") return null;
	if (isMobile) return null;

	const gps = ctx.mediaAsset?.gps as GpsMetadata | undefined;
	if (!gps?.hasGps) return null;

	const isStationary = isDegenerateBbox(gps.bbox);

	return (
		<section
			className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border"
			data-testid="map-view-section"
		>
			<header className="flex items-center justify-between gap-2 border-b px-2 py-1">
				<div className="flex items-center gap-2">
					{isStationary && (
						<span
							className="text-muted-foreground text-[10px] uppercase tracking-wide"
							title={t("plugin.map-view.stationary.title")}
							data-testid="map-view-stationary-hint"
						>
							{t("plugin.map-view.stationary.badge")}
						</span>
					)}
					{(gps.hasQuaternions || Boolean(ctx.mediaAsset?.gyro)) && (
						<HeadingToggle />
					)}
					<DopPicker />
					<BasemapPicker />
				</div>
			</header>
			<div className="min-h-40 flex-1">
				<Suspense fallback={<MapSkeleton />}>
					<MapLibreView
						ctx={ctx}
						mediaAssetId={
							gps.gpsDataRef ??
							(typeof ctx.mediaAsset?.id === "string" ? ctx.mediaAsset.id : "")
						}
					/>
				</Suspense>
			</div>
		</section>
	);
}

function MapSkeleton() {
	const t = useMapViewT();
	return (
		<div
			className="bg-muted/40 text-muted-foreground flex h-full w-full items-center justify-center text-xs"
			data-testid="map-view-skeleton"
		>
			{t("plugin.map-view.loading_map")}
		</div>
	);
}
