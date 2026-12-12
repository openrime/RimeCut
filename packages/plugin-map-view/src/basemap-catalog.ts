import type { StyleSpecification } from "maplibre-gl";
import type { BasemapId } from "./types";

/**
 * Basemap catalog. Vector styles are URLs to hosted style JSONs; raster
 * styles are template descriptors we assemble into a full MapLibre
 * `StyleSpecification` at runtime. Keeping raster templates as data (not
 * pre-built JSON) makes the entries auditable — reviewers can see tile
 * URLs, licenses, and attribution in one place.
 *
 * Layout is a `Record` because keys are the fixed `BasemapId` union —
 * static string-keyed lookup table per the workspace rule.
 */

interface VectorEntry {
	readonly kind: "vector";
	readonly label: string;
	readonly styleUrl: string;
	readonly attribution: string;
}

interface RasterEntry {
	readonly kind: "raster";
	readonly label: string;
	readonly tileUrls: readonly string[];
	readonly tileSize: number;
	readonly maxzoom: number;
	readonly attribution: string;
}

export type BasemapEntry = VectorEntry | RasterEntry;

export const BASEMAP_CATALOG: Record<BasemapId, BasemapEntry> = {
	"openfreemap-liberty": {
		kind: "vector",
		label: "OpenFreeMap Liberty",
		styleUrl: "https://tiles.openfreemap.org/styles/liberty",
		attribution: "© OpenFreeMap contributors, © OpenMapTiles, © OpenStreetMap contributors",
	},
	"openfreemap-positron": {
		kind: "vector",
		label: "OpenFreeMap Positron",
		styleUrl: "https://tiles.openfreemap.org/styles/positron",
		attribution: "© OpenFreeMap contributors, © OpenMapTiles, © OpenStreetMap contributors",
	},
	"openfreemap-bright": {
		kind: "vector",
		label: "OpenFreeMap Bright",
		styleUrl: "https://tiles.openfreemap.org/styles/bright",
		attribution: "© OpenFreeMap contributors, © OpenMapTiles, © OpenStreetMap contributors",
	},
	"osm-raster": {
		kind: "raster",
		label: "OpenStreetMap",
		tileUrls: [
			"https://a.tile.openstreetmap.org/{z}/{x}/{y}.png",
			"https://b.tile.openstreetmap.org/{z}/{x}/{y}.png",
			"https://c.tile.openstreetmap.org/{z}/{x}/{y}.png",
		],
		tileSize: 256,
		maxzoom: 19,
		attribution: "© OpenStreetMap contributors",
	},
	opentopomap: {
		kind: "raster",
		label: "OpenTopoMap",
		tileUrls: [
			"https://a.tile.opentopomap.org/{z}/{x}/{y}.png",
			"https://b.tile.opentopomap.org/{z}/{x}/{y}.png",
			"https://c.tile.opentopomap.org/{z}/{x}/{y}.png",
		],
		tileSize: 256,
		maxzoom: 17,
		attribution: "© OpenTopoMap (CC-BY-SA), SRTM | Map data © OpenStreetMap contributors",
	},
	"esri-satellite": {
		kind: "raster",
		label: "Esri World Imagery",
		tileUrls: [
			"https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
		],
		tileSize: 256,
		maxzoom: 19,
		attribution: "© Esri, i-cubed, USDA, USGS, AEX, GeoEye, Getmapping, Aerogrid, IGN, IGP, UPR-EGP, GIS User Community",
	},
};

/**
 * Ordered ID list for stable dropdown rendering — defined once and reused
 * so a UI change never diverges from the catalog itself.
 */
export const BASEMAP_ORDER: readonly BasemapId[] = [
	"openfreemap-liberty",
	"openfreemap-positron",
	"openfreemap-bright",
	"osm-raster",
	"opentopomap",
	"esri-satellite",
];

export const DEFAULT_BASEMAP_ID: BasemapId = "openfreemap-liberty";

/**
 * Resolve a basemap entry to a MapLibre input for `map.setStyle()`:
 *
 * - Vector → returns the style URL string; MapLibre fetches and expands it.
 * - Raster → returns a full inline `StyleSpecification` we assemble here.
 *
 * Assembly is memoized per id because MapLibre inspects style-object
 * identity to detect changes; returning a new object every render would
 * trigger a needless reload.
 */
const rasterStyleCache = new Map<BasemapId, StyleSpecification>();

export function resolveBasemapStyle(id: BasemapId): string | StyleSpecification {
	const entry = BASEMAP_CATALOG[id];
	if (entry.kind === "vector") return entry.styleUrl;

	const cached = rasterStyleCache.get(id);
	if (cached) return cached;

	const style: StyleSpecification = {
		version: 8,
		sources: {
			[id]: {
				type: "raster",
				tiles: [...entry.tileUrls],
				tileSize: entry.tileSize,
				maxzoom: entry.maxzoom,
				attribution: entry.attribution,
			},
		},
		layers: [
			{
				id: `${id}-layer`,
				type: "raster",
				source: id,
				minzoom: 0,
				maxzoom: 22,
			},
		],
	};
	rasterStyleCache.set(id, style);
	return style;
}
