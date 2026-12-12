import type { GpsTimeBase } from "@rimecut/media-telemetry";

/**
 * Metadata written to `MediaAsset.gps` when this plugin's mediaDetector fires.
 * Small, JSON-serializable, and independent of MapLibre — safe to persist.
 *
 * The full GPS sample array is stored in the media-telemetry IndexedDB
 * (`STORE_GPS[assetId]`) and lazily loaded by the map view via
 * `loadGpsTrack(assetId)`.
 */
export interface GpsMetadata {
	hasGps: true;
	/** Whether this asset also has quaternion samples (Phase 2 heading source A). */
	hasQuaternions: boolean;
	/** Number of GPS fixes in the stored track. */
	sampleCount: number;
	/**
	 * Empirical sample rate in Hz. `0` when the track has fewer than 2 samples
	 * or a zero-duration span (rare, treat as unknown).
	 */
	sampleRate: number;
	/** Axis-aligned bounding box, degrees. */
	bbox: GpsBoundingBox;
	/** Track wall-clock duration in seconds (last - first timestamp). */
	durationSec: number;
	/** Camera model reported by telemetry-parser, if any. */
	cameraModel?: string;
	/**
	 * Reference key for `loadGpsTrack(assetId)` — always equal to
	 * `MediaAsset.id` when produced by the current detector. Assets persisted
	 * before this field existed (or with hand-corrupted metadata) fall back
	 * to the asset id at render time, so it is not guaranteed present.
	 */
	gpsDataRef?: string;
	/**
	 * GNSS time base recorded at parse time: 'source-video' keeps raw
	 * video-relative offsets, 'unix' keeps epoch timestamps. Assets
	 * persisted before this field existed fall back to the legacy
	 * first-sample origin.
	 */
	gpsTimeBase?: GpsTimeBase;
}

export interface GpsBoundingBox {
	minLat: number;
	maxLat: number;
	minLon: number;
	maxLon: number;
}

/**
 * Basemap catalog IDs. Full style URLs / raster templates live in
 * `basemap-catalog.ts` (P1.5). Kept here so downstream consumers (agent
 * skills, tests) can type-check without importing the catalog.
 */
export type BasemapId =
	| "openfreemap-liberty"
	| "openfreemap-positron"
	| "openfreemap-bright"
	| "osm-raster"
	| "opentopomap"
	| "esri-satellite";
