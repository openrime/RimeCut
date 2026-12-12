import type {
	GpsPoint,
	GpsTimeBase,
	MediaTelemetry,
	QuaternionSample,
} from "./types";

/**
 * Gauge data channel: a time series plus metadata. The single data
 * abstraction between gauges and data sources (design doc §3.1). Both
 * A-source (telemetry, pre-sampled) and B-source (movement-derived,
 * live-evaluated) channels share this shape; gauges are oblivious to the
 * difference.
 */
export interface GaugeChannel {
	/** Stable channel id: lowercase, no vendor prefix ("speed", "view-tilt"). */
	id: string;
	/** Scalar (continuous quantity) or discrete (enumerated states / events). */
	kind: "scalar" | "discrete";
	/** Source category; loading-layer/panel grouping only, gauges are agnostic. */
	source: "telemetry" | "movement";
	/** i18n key for the display name. */
	labelKey: string;
	/** Canonical unit (m/s, m, deg, %, W); gauges convert for display. */
	unit: string;
	/** Uniform sampling (GoPro GPS convention): index = elapsedSec × rate. */
	samplingRateHz?: number;
	/** Or non-uniform sampling times in seconds relative to video start. */
	times?: Float64Array;
	/** Values paired with times/rate. NaN = gap (lost fix / no data). */
	values?: Float64Array;
	timeBase?: GpsTimeBase;
	/**
	 * B-source only: live evaluation closure over the movement evaluator.
	 * Returns NaN when no panorama/movement data exists at the given time.
	 */
	evaluate?: (timelineTicks: number) => number;
	/** Discrete channels: enum value table with i18n labels. */
	states?: Record<number, { labelKey: string }>;
}

/** Gradient smoothing window in seconds (design doc §3.1, default 10 s). */
const GRADIENT_WINDOW_SEC = 10;

/** Below this ground speed GPS bearing is unreliable (design doc §3.1). */
const GPS_BEARING_MIN_SPEED_MPS = 0.5;

/** Meters per degree of latitude used by the haversine approximation. */
const METERS_PER_DEGREE_LAT = 111_195;

function gpsTimeSec(point: GpsPoint): number {
	return point.timestamp_us / 1_000_000;
}

function sanitizeGpsPoints(rawGps: readonly GpsPoint[]): GpsPoint[] {
	if (rawGps.length === 0) return [];
	// GPMF stores GPS chunks in file order, and multi-chunk recordings
	// interleave them (1 s, 2 s, 5 s, 3 s, 4 s). Dropping every timestamp
	// below the running maximum discarded those valid rows; restore
	// chronological order instead. The sort is stable (ES2019+), so equal
	// timestamps keep their parse order and duplicates are retained — the
	// same policy `sampleChannel` interpolation already assumes.
	const valid: GpsPoint[] = [];
	for (let i = 0; i < rawGps.length; i++) {
		const p = rawGps[i];
		if (!p || !Number.isFinite(p.timestamp_us)) continue;
		valid.push(p);
	}
	valid.sort((a, b) => a.timestamp_us - b.timestamp_us);
	return valid;
}

// Explicit times array with source offset replaces rate-only indexing
function deriveGpsTimes(
	gps: readonly GpsPoint[],
	timeBase?: GpsTimeBase,
): Float64Array {
	if (gps.length === 0) return new Float64Array(0);
	const times = new Float64Array(gps.length);
	const originUs = timeBase === "source-video" ? 0 : gps[0].timestamp_us;
	for (let i = 0; i < gps.length; i++) {
		times[i] = (gps[i].timestamp_us - originUs) / 1_000_000;
	}
	return times;
}

function horizontalDistanceMeters(a: GpsPoint, b: GpsPoint): number {
	// Telemetry deltas are small; equirectangular approximation is exact
	// enough for slope and bearing math and avoids per-sample trig weight.
	const dLat = (b.lat - a.lat) * METERS_PER_DEGREE_LAT;
	const meanLatRad = ((a.lat + b.lat) / 2) * (Math.PI / 180);
	const dLon = (b.lon - a.lon) * METERS_PER_DEGREE_LAT * Math.cos(meanLatRad);
	return Math.hypot(dLat, dLon);
}

function bearingDeg(a: GpsPoint, b: GpsPoint): number {
	const dLat = (b.lat - a.lat) * METERS_PER_DEGREE_LAT;
	const meanLatRad = ((a.lat + b.lat) / 2) * (Math.PI / 180);
	const dLon = (b.lon - a.lon) * METERS_PER_DEGREE_LAT * Math.cos(meanLatRad);
	const deg = (Math.atan2(dLon, dLat) * 180) / Math.PI;
	return (deg + 360) % 360;
}

/**
 * Yaw of a GoPro quaternion sample in compass degrees `[0, 360)`.
 *
 * Wire order: GoPro emits `(w, x, z, y)`, read positionally into
 * `{w,x,y,z}`, so the stored field `y` carries the physical Z (up)
 * component and `z` carries physical Y (forward) — the same correction
 * as plugin-map-view's `quatToYawRad`. Hamilton Z-extraction on the
 * mislabelled fields: `atan2(2(w·y + x·z), 1 - 2(y² + z²))`, negated to
 * compass clockwise convention, normalized to `[0, 360)`.
 */
export function quatToYawDeg(sample: QuaternionSample): number {
	const { w, x, y, z } = sample;
	const yawRad = Math.atan2(2 * (w * y + x * z), 1 - 2 * (y * y + z * z));
	const compassDeg = -(yawRad * 180) / Math.PI;
	return ((compassDeg % 360) + 360) % 360;
}

function scalarChannel(args: {
	id: string;
	unit: string;
	values: Float64Array;
	samplingRateHz?: number;
	times?: Float64Array;
	timeBase?: GpsTimeBase;
}): GaugeChannel {
	return {
		id: args.id,
		kind: "scalar",
		source: "telemetry",
		labelKey: `gauge.channel.${args.id}`,
		unit: args.unit,
		samplingRateHz: args.samplingRateHz,
		times: args.times,
		values: args.values,
		timeBase: args.timeBase,
	};
}

function deriveSpeedValues(gps: readonly GpsPoint[]): Float64Array {
	const values = new Float64Array(gps.length);
	for (let i = 0; i < gps.length; i++) {
		if (gps[i].isAcquired === false) {
			values[i] = Number.NaN;
			continue;
		}
		const speed = gps[i].speed;
		if (speed !== undefined) {
			// Present-but-NaN is an explicit sensor gap: pass it through so
			// drivers apply hold/blank semantics instead of inventing data.
			values[i] = speed;
			continue;
		}
		// Fallback: finite difference against the previous acquired point.
		if (i === 0) {
			values[i] = Number.NaN;
			continue;
		}
		const prev = gps[i - 1];
		if (prev.isAcquired === false) {
			values[i] = Number.NaN;
			continue;
		}
		const dt = gpsTimeSec(gps[i]) - gpsTimeSec(prev);
		if (dt <= 0) {
			values[i] = Number.NaN;
			continue;
		}
		values[i] = horizontalDistanceMeters(prev, gps[i]) / dt;
	}
	return values;
}

/**
 * Sliding-window linear regression of altitude over horizontal distance;
 * slope × 100 = grade percent. Window is `GRADIENT_WINDOW_SEC` (clamped to
 * the track span); windows with fewer than two distinct positions yield NaN.
 */
function deriveGradientValues(
	gps: readonly GpsPoint[],
	rateHz: number | undefined,
): Float64Array {
	const values = new Float64Array(gps.length);
	const rate = rateHz && rateHz > 0 ? rateHz : 1;
	const windowSamples = Math.max(2, Math.round(GRADIENT_WINDOW_SEC * rate));
	// Cumulative horizontal distance from the track start: the regression
	// x-axis. Computed once, O(n).
	const distances = new Float64Array(gps.length);
	for (let j = 1; j < gps.length; j++) {
		distances[j] =
			distances[j - 1] + horizontalDistanceMeters(gps[j - 1], gps[j]);
	}
	for (let i = 0; i < gps.length; i++) {
		if (gps[i].isAcquired === false) {
			values[i] = Number.NaN;
			continue;
		}
		const half = Math.floor(windowSamples / 2);
		const start = Math.max(0, i - half);
		const end = Math.min(gps.length, i + half + 1);
		// Least squares of alt over horizontal distance.
		let n = 0;
		let sumX = 0;
		let sumY = 0;
		let sumXY = 0;
		let sumXX = 0;
		for (let j = start; j < end; j++) {
			const x = distances[j] - distances[start];
			if (!Number.isFinite(x)) continue;
			const y = gps[j].alt;
			if (!Number.isFinite(y)) continue;
			n++;
			sumX += x;
			sumY += y;
			sumXY += x * y;
			sumXX += x * x;
		}
		if (n < 2) {
			values[i] = Number.NaN;
			continue;
		}
		const denominator = n * sumXX - sumX * sumX;
		if (denominator === 0) {
			values[i] = Number.NaN;
			continue;
		}
		const slope = (n * sumXY - sumX * sumY) / denominator;
		values[i] = slope * 100;
	}
	return values;
}

function deriveHeadingChannel(
	gps: readonly GpsPoint[],
	quaternions: readonly QuaternionSample[] | undefined,
	rateHz: number | undefined,
	gpsTimes?: Float64Array,
	timeBase?: GpsTimeBase,
): GaugeChannel {
	const base = {
		id: "heading",
		kind: "scalar" as const,
		source: "telemetry" as const,
		labelKey: "gauge.channel.heading",
		unit: "deg",
		timeBase,
	};
	if (quaternions && quaternions.length > 0) {
		// Quaternions are authoritative and run on their own timeline.
		return {
			...base,
			times: Float64Array.from(quaternions, (q) => q.timestamp_us / 1_000_000),
			values: Float64Array.from(quaternions, quatToYawDeg),
		};
	}
	// GPS bearing fallback: valid only while moving (design doc §3.1).
	const values = new Float64Array(gps.length);
	const speeds = deriveSpeedValues(gps);
	for (let i = 0; i < gps.length; i++) {
		if (
			i === 0 ||
			gps[i].isAcquired === false ||
			gps[i - 1].isAcquired === false
		) {
			values[i] = Number.NaN;
			continue;
		}
		if (!Number.isFinite(speeds[i]) || speeds[i] <= GPS_BEARING_MIN_SPEED_MPS) {
			values[i] = Number.NaN;
			continue;
		}
		values[i] = bearingDeg(gps[i - 1], gps[i]);
	}
	return { ...base, samplingRateHz: rateHz, times: gpsTimes, values };
}

/**
 * Derive the public baseline A-source channels from stored telemetry
 * (design doc §3.1): speed, altitude, gradient, temperature, heading,
 * datetime, gps-fix. Pure function of the telemetry snapshot; empty
 * telemetry yields empty/NaN channels, never a throw (§6.4).
 */
export function deriveTelemetryChannels({
	telemetry,
}: {
	telemetry: MediaTelemetry;
}): GaugeChannel[] {
	const gps = sanitizeGpsPoints(telemetry.gps ?? []);
	const rate = telemetry.gpsSamplingRateHz;
	const timeBase = telemetry.gpsTimeBase;
	const gpsTimes = deriveGpsTimes(gps, timeBase);
	const channels: GaugeChannel[] = [
		scalarChannel({
			id: "speed",
			unit: "m/s",
			values: deriveSpeedValues(gps),
			samplingRateHz: rate,
			times: gpsTimes,
			timeBase,
		}),
		scalarChannel({
			id: "altitude",
			unit: "m",
			values: Float64Array.from(gps, (p) =>
				p.isAcquired === false ? Number.NaN : p.alt,
			),
			samplingRateHz: rate,
			times: gpsTimes,
			timeBase,
		}),
		scalarChannel({
			id: "gradient",
			unit: "%",
			values: deriveGradientValues(gps, rate),
			samplingRateHz: rate,
			times: gpsTimes,
			timeBase,
		}),
		scalarChannel({
			id: "temperature",
			unit: "°C",
			// BARO temperature is not represented in the shared telemetry
			// model yet (§10 risk): the channel stays defined but empty so
			// premium providers can fill it and panels can filter it out.
			values: new Float64Array(gps.length).fill(Number.NaN),
			times: gpsTimes,
			samplingRateHz: rate,
			timeBase,
		}),
		deriveHeadingChannel(gps, telemetry.quaternions, rate, gpsTimes, timeBase),
		// GPMF timestamps are microseconds since video start, not epoch;
		// absolute time requires a premium `Frmi` capture-time provider, so
		// the baseline channel stays NaN until one merges in (design §3.1).
		scalarChannel({
			id: "datetime",
			unit: "ms",
			values: new Float64Array(gps.length).fill(Number.NaN),
			samplingRateHz: rate,
			times: gpsTimes,
			timeBase,
		}),
		{
			id: "gps-fix",
			kind: "discrete",
			source: "telemetry",
			labelKey: "gauge.channel.gps-fix",
			unit: "",
			samplingRateHz: rate,
			times: gpsTimes,
			timeBase,
			values: Float64Array.from(gps, (p) => (p.isAcquired === false ? 0 : 1)),
			states: {
				0: { labelKey: "gauge.state.gps-fix.lost" },
				1: { labelKey: "gauge.state.gps-fix.acquired" },
			},
		},
	];
	return channels;
}

/**
 * Sample an A-source channel at a source-media time in seconds. Uniform
 * channels index by `seconds × rate` (map-view convention); non-uniform
 * channels binary-search `times` and linearly interpolate. Out-of-range
 * times hold the boundary value; channels without arrays yield NaN.
 */
export function sampleChannel({
	channel,
	timeSec,
}: {
	channel: GaugeChannel;
	timeSec: number;
}): number {
	if (channel.times && channel.values && channel.times.length > 0) {
		return sampleNonUniform({
			times: channel.times,
			values: channel.values,
			timeBase: channel.timeBase,
			kind: channel.kind,
			timeSec,
		});
	}
	if (channel.samplingRateHz && channel.values && channel.values.length > 0) {
		const index = Math.round(timeSec * channel.samplingRateHz);
		const clamped = Math.min(channel.values.length - 1, Math.max(0, index));
		return channel.values[clamped];
	}
	return Number.NaN;
}

function sampleNonUniform({
	times,
	values,
	timeBase,
	kind,
	timeSec,
}: {
	times: Float64Array;
	values: Float64Array;
	timeBase?: GpsTimeBase;
	kind: "scalar" | "discrete";
	timeSec: number;
}): number {
	if (timeSec < times[0]) {
		if (timeBase === "source-video") {
			return kind === "discrete" ? 0 : Number.NaN;
		}
		return values[0];
	}
	if (timeSec >= times[times.length - 1]) {
		return values[values.length - 1];
	}
	let lo = 0;
	let hi = times.length - 1;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		if (times[mid] <= timeSec) {
			lo = mid;
		} else {
			hi = mid;
		}
	}
	if (kind === "discrete" || timeSec === times[lo]) {
		return values[lo];
	}
	if (timeSec === times[hi]) {
		return values[hi];
	}
	const valLo = values[lo];
	const valHi = values[hi];
	if (Number.isNaN(valLo) || Number.isNaN(valHi)) {
		return Number.NaN;
	}
	const span = times[hi] - times[lo];
	if (span <= 0) {
		return valLo;
	}
	const t = (timeSec - times[lo]) / span;
	return valLo + (valHi - valLo) * t;
}
