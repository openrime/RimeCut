import type { GpsPoint, GpsTimeBase } from "@rimecut/media-telemetry";
import type { GpsBoundingBox } from "./types";

/**
 * Sample projected into a form usable by:
 *   - `useCurrentPosition` (needs `t_ticks` for source-time binary search).
 *   - MapLibre marker updates (needs `lon`/`lat`).
 *
 * `t_ticks` is source-local relative to the first raw GNSS timestamp.
 * The host maps timeline ticks through trim and retime before sampling.
 *
 * `speedMps` is retained verbatim from telemetry (may be `undefined` for
 * cameras that omit it, e.g. some Insta360 firmware).
 */
export interface TrackSample {
	readonly t_ticks: number;
	readonly lon: number;
	readonly lat: number;
	readonly alt: number;
	readonly speedMps: number | undefined;
	/**
	 * PDOP forwarded from the source `GpsPoint`. `undefined` for
	 * sources that don't emit DOP (GPS5, CAMM, Insta360). Used only
	 * by `filterTrackByDop` to build a display-only subset — the
	 * locator marker never looks at this field.
	 */
	readonly dop: number | undefined;
	/**
	 * `true` when the GPS receiver had a fix at this sample. Rows with
	 * `isAcquired === false` occupy their timeline slot but should not
	 * be drawn on the map — the marker code searches backward to the
	 * nearest acquired neighbour for display.
	 */
	readonly isAcquired: boolean;
}

/**
 * Compact projected track. `samples` is the sorted timeline of
 * projected points; `bbox` is precomputed once at build time so the map
 * can `fitBounds` in a single call without re-scanning.
 */
export interface ProjectedTrack {
	readonly samples: readonly TrackSample[];
	readonly bbox: GpsBoundingBox;
	/**
	 * Origin timestamp (microseconds) of the first raw GPS sample, mapped to
	 * `t_ticks: 0`. Query epoch time is originUs + sourceTicks / 0.12.
	 * Quaternion timestamps have a separate, video-relative clock.
	 */
	readonly originUs: number;
	/** GNSS time base the track was projected from (video-relative or epoch). */
	readonly timeBase?: GpsTimeBase;
}

/**
 * `TICKS_PER_SECOND` from `rimecut-wasm` is 120 000 (see
 * `apps/web/src/lib/wasm/mock-values.ts` mirror). GPS timestamps arrive
 * in microseconds — convert with a single multiply to avoid floating
 * error from a divide-then-multiply round-trip.
 *
 * Duplicated as a numeric literal here (not imported from rimecut-wasm)
 * so `track-projection` stays WASM-free and testable in bun without the
 * host's `wasm-mock` preload.
 */
const TICKS_PER_MICROSECOND = 120_000 / 1_000_000;

/**
 * Reserved for future non-DOP options (e.g. speed-based filtering).
 * Kept as a struct so callers can opt in without breaking the many
 * test fixtures already passing a bare `gps` array.
 *
 * DOP filtering intentionally lives OUTSIDE this call — see
 * `filterTrackByDop`. Rationale: DOP filtering is a *display* concern
 * (dropping high-error points from the polyline for visual clarity)
 * but the current-position marker MUST index into the raw track to
 * stay synchronized with the playhead. Mixing the two in one
 * projection makes marker drift proportional to the amount of
 * garbage data (worst exactly where users notice it).
 */
export interface ProjectTrackOptions {
	/** Timebase configuration: 'source-video' preserves video-relative origin. */
	readonly timeBase?: GpsTimeBase;
	readonly _reserved?: never;
}

/**
 * Convert GPS samples into source-local samples referenced to the first
 * raw GNSS timestamp. Non-finite coordinates/timestamps and non-increasing
 * timestamps are rejected. Unlocked rows remain to preserve lost-fix gaps;
 * DOP filtering affects only display geometry, never position sampling.
 *
 * The first RAW sample's timestamp becomes the origin (0 ticks).
 * `throw` on all-rows-dropped so the caller knows to render an empty
 * state instead of an invalid map.
 */
export function projectTrack(
	gps: readonly GpsPoint[],
	// Options configure time domain projection (source-video vs legacy epoch).
	options: ProjectTrackOptions = {},
): ProjectedTrack {
	if (gps.length === 0) {
		throw new Error("projectTrack requires at least one sample");
	}

	// Preserve unlocked rows so timestamp queries can hold the last valid fix
	// across gaps rather than interpolating through invalid coordinates.
	//
	// The only rejections here are cases that would make the sample
	// object itself unusable:
	//   - non-finite lat/lon/timestamp (parser corruption)
	//   - strict timestamp regression (mid-stream GPMF firmware bug)
	//
	// `lat==0 && lon==0` (pre-lock GoPro sentinel) is KEPT — flagged
	// via `isAcquired: false` so display code can skip drawing it.
	// bbox and displayable geometry are computed over acquired rows
	// only, so keeping the sentinel doesn't stretch the map.
	// GPMF containers store GPS5/GPS9 chunks in file order; multi-chunk
	// recordings (long clips, fragmented MP4s) can interleave them as
	// 1s,2s,5s,3s,4s. Dropping regressions would zigzag the polyline;
	// restore chronological order first (stable, so equal timestamps keep
	// parse order) and only then drop exact-duplicate timestamps.
	const candidates = gps.filter(
		(p) =>
			Number.isFinite(p.lat) &&
			Number.isFinite(p.lon) &&
			Number.isFinite(p.timestamp_us),
	);
	candidates.sort((a, b) => a.timestamp_us - b.timestamp_us);
	const accepted: GpsPoint[] = [];
	let lastAcceptedTs = -Infinity;
	for (const p of candidates) {
		if (p.timestamp_us === lastAcceptedTs) continue;
		lastAcceptedTs = p.timestamp_us;
		accepted.push(p);
	}
	if (accepted.length === 0) {
		throw new Error(
			"projectTrack: all GPS samples were degenerate (corrupt data)",
		);
	}
	// source-video preserves raw video-relative offset; unmarked/epoch subtracts first sample
	const origin_us =
		options.timeBase === "source-video" ? 0 : accepted[0].timestamp_us;
	const samples: TrackSample[] = new Array(accepted.length);

	let minLat = Infinity;
	let maxLat = -Infinity;
	let minLon = Infinity;
	let maxLon = -Infinity;
	let anyAcquired = false;

	for (let i = 0; i < accepted.length; i++) {
		const p = accepted[i];
		// Explicit unlock detection covers both the raw-flag path and
		// the sentinel-coordinate path (some GoPro firmwares emit
		// `isAcquired: true` with lat=lon=0 during warm-up).
		const isAcquired = p.isAcquired !== false && !(p.lat === 0 && p.lon === 0);
		samples[i] = {
			t_ticks: (p.timestamp_us - origin_us) * TICKS_PER_MICROSECOND,
			lon: p.lon,
			lat: p.lat,
			alt: p.alt,
			speedMps: p.speed,
			dop: p.dop,
			isAcquired,
		};
		if (isAcquired) {
			anyAcquired = true;
			if (p.lat < minLat) minLat = p.lat;
			if (p.lat > maxLat) maxLat = p.lat;
			if (p.lon < minLon) minLon = p.lon;
			if (p.lon > maxLon) maxLon = p.lon;
		}
	}

	// All samples unacquired → bbox is meaningless. Degenerate zeros so
	// callers gate on `isDegenerateBbox`; the marker still functions
	// (parks at the first acquired sample it eventually finds; if none,
	// invisible).
	if (!anyAcquired) {
		minLat = 0;
		maxLat = 0;
		minLon = 0;
		maxLon = 0;
	}

	return {
		samples,
		bbox: { minLat, maxLat, minLon, maxLon },
		originUs: origin_us,
		timeBase: options.timeBase,
	};
}

/**
 * Return a track containing only samples whose `dop` is `<= maxDop`
 * (or missing). Samples with `dop === undefined` are always kept —
 * DOP is only carried by GoPro GPS9 today, and gating on "no DOP"
 * would collapse every legacy GPS5 / CAMM / Insta360 clip.
 *
 * The returned track:
 *   - Keeps the ORIGINAL `originUs` — timeline correspondence
 *     unchanged.
 *   - Recomputes bbox from the surviving samples so `fitBounds`
 *     zooms to the clean subset.
 *   - Preserves per-sample `t_ticks` verbatim; consumers drawing a
 *     polyline from `toGeoJsonLine` still see samples at their real
 *     video-time positions.
 *
 * Use this for the *display* projection (polyline + bbox). Do NOT
 * feed it to `useCurrentPosition` — the marker must track the raw
 * (unfiltered) projection to keep step with the playhead through
 * garbage regions.
 *
 * Returns the input track unchanged when `maxDop` is `undefined`.
 * Returns `null` when the filter drops every sample: callers should
 * fall back to the raw track for display in that case.
 */
export function filterTrackByDop(
	track: ProjectedTrack,
	maxDop: number | undefined,
): ProjectedTrack | null {
	if (maxDop === undefined) return track;
	const kept: TrackSample[] = [];
	let minLat = Infinity;
	let maxLat = -Infinity;
	let minLon = Infinity;
	let maxLon = -Infinity;
	for (const s of track.samples) {
		if (s.dop !== undefined && s.dop > maxDop) continue;
		kept.push(s);
		if (s.lat < minLat) minLat = s.lat;
		if (s.lat > maxLat) maxLat = s.lat;
		if (s.lon < minLon) minLon = s.lon;
		if (s.lon > maxLon) maxLon = s.lon;
	}
	if (kept.length === 0) return null;
	return {
		samples: kept,
		bbox: { minLat, maxLat, minLon, maxLon },
		originUs: track.originUs,
		timeBase: track.timeBase,
	};
}

/**
 * Average PDOP across samples that carry one — mirrors gfplayer's
 * `getValidDopThreshold`. Used as the auto-default for the display
 * filter so new users get a reasonable line without touching a knob.
 *
 * Returns `undefined` when no sample carries DOP (GPS5, CAMM,
 * Insta360). Callers should treat that as "cannot auto-configure —
 * show the raw track and hide the DOP selector".
 */
export function computeAverageDop(track: ProjectedTrack): number | undefined {
	let sum = 0;
	let count = 0;
	for (const s of track.samples) {
		if (s.dop === undefined) continue;
		sum += s.dop;
		count += 1;
	}
	return count > 0 ? sum / count : undefined;
}

/**
 * GeoJSON LineString source data for the MapLibre track layer. Kept as
 * a separate builder so the map component can call `source.setData()`
 * with a stable object shape; also keeps `projectTrack` output
 * general-purpose (used by heading calc / current position too).
 */
export function toGeoJsonLine(
	track: ProjectedTrack,
): GeoJSON.Feature<GeoJSON.LineString> {
	// Draw only acquired samples. Unacquired rows (pre-lock sentinels,
	// lost-fix bursts) would zigzag the polyline through Null Island
	// or teleport across the map. They stay in `track.samples` for
	// marker sync; the display filter here keeps the line clean.
	const coordinates: [number, number][] = [];
	for (const s of track.samples) {
		if (!s.isAcquired) continue;
		coordinates.push([s.lon, s.lat]);
	}
	return {
		type: "Feature",
		properties: {},
		geometry: {
			type: "LineString",
			coordinates,
		},
	};
}

/**
 * Convert `GpsBoundingBox` (design's internal shape) to MapLibre's
 * `LngLatBoundsLike` — `[[west, south], [east, north]]`.
 */
export function bboxToLngLatBounds(
	bbox: GpsBoundingBox,
): [[number, number], [number, number]] {
	return [
		[bbox.minLon, bbox.minLat],
		[bbox.maxLon, bbox.maxLat],
	];
}

/**
 * Linear interpolation between two samples at clip-local time `t`.
 * Assumes `a.t_ticks <= t <= b.t_ticks`. Kept as a small helper so
 * `useCurrentPosition` and any future export-overlay share one recipe.
 *
 * Lat/lon interpolation is straight linear — over sub-second gaps at
 * driving-scale speeds (< 60 m/s), the great-circle error is well
 * below one pixel at any reasonable zoom. If a future feature ever
 * needs it (e.g. aviation footage over long GPS dropouts), swap for
 * slerp on the unit sphere.
 */
export function lerpSample(
	a: TrackSample,
	b: TrackSample,
	t: number,
): TrackSample {
	const span = b.t_ticks - a.t_ticks;
	const u = span > 0 ? (t - a.t_ticks) / span : 0;
	return {
		t_ticks: t,
		lon: a.lon + (b.lon - a.lon) * u,
		lat: a.lat + (b.lat - a.lat) * u,
		alt: a.alt + (b.alt - a.alt) * u,
		speedMps:
			a.speedMps !== undefined && b.speedMps !== undefined
				? a.speedMps + (b.speedMps - a.speedMps) * u
				: (a.speedMps ?? b.speedMps),
		// DOP is a receiver-quality metric, not a physical quantity
		// that lerps meaningfully. Report the worse of the two — a
		// consumer using this for gating gets the honest bound.
		dop:
			a.dop !== undefined && b.dop !== undefined
				? Math.max(a.dop, b.dop)
				: (a.dop ?? b.dop),
		// Interpolation between two acquired samples is acquired.
		// If either endpoint is unlocked the caller (marker) has
		// already searched backward to acquired anchors, so this
		// branch is unreachable in practice; report the AND of the
		// two flags for correctness anyway.
		isAcquired: a.isAcquired && b.isAcquired,
	};
}

/**
 * Locate the sample containing clip-local time `t`. Returns the exact
 * sample when landing on a point, or the interpolation between the two
 * bracketing samples. Returns `null` only when the track is empty
 * (defensive; caller normally guarantees non-empty), before the first fix
 * on a `source-video` timeline, or before a delayed first sample.
 *
 * Uses `upper_bound`-style binary search (O(log n)) to keep 60 fps
 * playhead updates cheap even at 16 k points.
 */
export function sampleAtLocalTime(
	track: ProjectedTrack,
	t_ticks: number,
): TrackSample | null {
	const samples = track.samples;
	if (samples.length === 0) return null;
	// Missing GPS before first sample yields null instead of faking earlier position
	if (track.timeBase === "source-video" && t_ticks < samples[0].t_ticks) {
		return null;
	}
	if (samples[0].t_ticks > 0 && t_ticks < samples[0].t_ticks) {
		return null;
	}
	let lo = 0;
	let hi = samples.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const sample = samples[mid];
		if (sample && sample.t_ticks > t_ticks) hi = mid;
		else lo = mid + 1;
	}
	const beforeIndex = Math.max(0, lo - 1);
	let acquiredIndex = beforeIndex;
	while (acquiredIndex >= 0 && !samples[acquiredIndex]?.isAcquired)
		acquiredIndex--;
	const before = samples[acquiredIndex];
	if (!before) return null;
	const after = samples[lo];
	// Hold the last fix across lost-fix gaps; never interpolate through invalid coordinates.
	if (
		acquiredIndex !== beforeIndex ||
		!after?.isAcquired ||
		t_ticks <= before.t_ticks
	)
		return before;
	return lerpSample(before, after, t_ticks);
}

/**
 * Marker placement for the current playhead. A `null` sample means there is
 * no fix at this source time — before the first sample on a `source-video`
 * timeline (delayed GPS start), or after seeking back into that window from
 * a later position. Callers must HIDE the pip rather than leave it parked at
 * a future/stale coordinate; the next valid sample restores it.
 *
 * Pure so the hide/restore policy is testable without MapLibre or a DOM.
 */
export type PositionMarkerPlacement =
	| { readonly visible: false }
	| { readonly visible: true; readonly lon: number; readonly lat: number };

export function resolvePositionMarker(
	sample: TrackSample | null,
): PositionMarkerPlacement {
	if (!sample) return { visible: false };
	return { visible: true, lon: sample.lon, lat: sample.lat };
}

/**
 * A bbox is degenerate when its lat and lon span collapse to a point
 * (or effectively so). GPS units on a stationary tripod are the usual
 * cause; MapLibre `fitBounds` with a zero-area box zooms to `maxZoom`
 * and looks broken. The map view surfaces this as a lightweight
 * "GPS stationary" hint instead.
 *
 * Threshold: 1e-6 degrees ≈ 11 cm at the equator — well below any GNSS
 * receiver's realistic precision, so drift jitter still registers as
 * a real (small) bbox.
 */
export function isDegenerateBbox(bbox: GpsBoundingBox): boolean {
	const latSpan = bbox.maxLat - bbox.minLat;
	const lonSpan = bbox.maxLon - bbox.minLon;
	return latSpan < 1e-6 && lonSpan < 1e-6;
}

/**
 * Spherical Web Mercator forward projection — degrees → normalized
 * `[x, y]` in the unit square `[0, 1]²`, y=0 at the north pole.
 *
 * The canvas fallback uses this to plot the raw track shape without a
 * basemap. Only shape matters, so we skip the ellipsoidal correction
 * (WGS-84) — the drop in fidelity is invisible at pixel scales inside a
 * 320×240 mini panel and keeps the fallback dependency-free.
 *
 * Latitudes past ±85.05° are clamped: `tan(π/4 + φ/2)` blows up at the
 * poles and no real footage lives there anyway.
 */
const WM_LAT_LIMIT_RAD = Math.atan(Math.sinh(Math.PI)); // ≈ 85.05113°
export function webMercatorProject(
	lon: number,
	lat: number,
): { x: number; y: number } {
	const lonRad = (lon * Math.PI) / 180;
	const latRad = Math.max(
		-WM_LAT_LIMIT_RAD,
		Math.min(WM_LAT_LIMIT_RAD, (lat * Math.PI) / 180),
	);
	const x = (lonRad + Math.PI) / (2 * Math.PI);
	const y =
		(Math.PI - Math.log(Math.tan(Math.PI / 4 + latRad / 2))) / (2 * Math.PI);
	return { x, y };
}

/**
 * Pixel-space projection for a `ProjectedTrack` given a canvas viewport.
 * Fits the track's bbox into the box `[padding, viewport - padding]`
 * while preserving aspect ratio. Returns `null` for a degenerate bbox
 * (caller should render the "stationary" hint instead).
 */
export function projectTrackToCanvas(
	track: ProjectedTrack,
	viewport: { width: number; height: number; padding?: number },
): {
	polyline: { x: number; y: number }[];
	mapSample: (lon: number, lat: number) => { x: number; y: number };
} | null {
	if (isDegenerateBbox(track.bbox)) return null;
	const padding = viewport.padding ?? 8;
	const innerW = Math.max(1, viewport.width - padding * 2);
	const innerH = Math.max(1, viewport.height - padding * 2);

	const sw = webMercatorProject(track.bbox.minLon, track.bbox.minLat);
	const ne = webMercatorProject(track.bbox.maxLon, track.bbox.maxLat);
	// Web Mercator y grows southward → SW has larger y than NE.
	const dx = ne.x - sw.x;
	const dy = sw.y - ne.y;
	if (dx <= 0 || dy <= 0) return null;

	const scale = Math.min(innerW / dx, innerH / dy);
	// Center the projected track inside the padded box.
	const offsetX = padding + (innerW - dx * scale) / 2;
	const offsetY = padding + (innerH - dy * scale) / 2;

	const mapSample = (lon: number, lat: number) => {
		const p = webMercatorProject(lon, lat);
		return {
			x: offsetX + (p.x - sw.x) * scale,
			y: offsetY + (sw.y - p.y) * scale,
		};
	};

	const polyline = track.samples.map((s) => mapSample(s.lon, s.lat));
	return { polyline, mapSample };
}
