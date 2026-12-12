import type { QuaternionSample } from "@rimecut/media-telemetry";

/**
 * Clip-local heading sample: yaw in radians, aligned to the same
 * `t_ticks` basis as `ProjectedTrack.samples` so both tracks can be
 * sampled by a single playhead value.
 *
 * `yawRad` is in the camera-fusion frame:
 *   - 0 rad = the camera's forward axis at the moment of `originUs`.
 *   - Positive = clockwise when viewed from above (nautical / compass
 *     convention; matches CSS `rotate(deg)`).
 *
 * The frame is NOT geographic-north-referenced. GoPro `CORI`/`IORI`
 * quaternions are anchored to the sensor's initial orientation, not
 * the magnetic compass. `computeNorthOffsetRad` derives a per-clip
 * offset from GPS movement direction so the arrow points toward
 * true north on the map.
 */
export interface HeadingSample {
	readonly t_ticks: number;
	readonly yawRad: number;
}

export interface ProjectedHeading {
	readonly samples: readonly HeadingSample[];
	readonly originUs: number;
}

/**
 * `TICKS_PER_SECOND` = 120 000 (mirrored from `rimecut-wasm`; see the
 * duplicate in `track-projection.ts` for why the constant is inlined
 * rather than imported).
 */
const TICKS_PER_MICROSECOND = 120_000 / 1_000_000;

/**
 * Yaw extraction from a unit quaternion carrying a GoPro CORI×IORI
 * rotation.
 *
 * Axis convention (per gpmf-parser issue #180, confirmed against real
 * HERO11 files):
 *   - Wire order emitted by GoPro is `(w, x, z, y)` — but our upstream
 *     `telemetry-parser` reads them positionally as
 *     `Quaternion { w, x, y, z }`. That means the struct field named
 *     `y` actually carries the **Z (up)** component and vice versa.
 *   - GoPro camera-body frame is right-handed with
 *     X = right, Y = forward, Z = up. Yaw is the rotation about Z.
 *
 * Standard Hamilton Z-axis extraction is
 *   `yaw = atan2(2(wz + xy), 1 - 2(y² + z²))`
 * Substituting our mislabelled fields (fork-`y` = real-Z,
 * fork-`z` = real-Y):
 *   `yaw = atan2(2(w·y + x·z), 1 - 2(z² + y²))`
 * (Denominator `y² + z²` is unchanged by the swap.)
 *
 * Returned range: `[-π, π]`. Sign matches `atan2`: positive = CCW
 * looking down the up-axis (math convention). `projectHeading` negates
 * so downstream code can treat the result as compass CW.
 */
export function quatToYawRad(q: QuaternionSample): number {
	const { w, x, y, z } = q;
	const siny_cosp = 2 * (w * y + x * z);
	const cosy_cosp = 1 - 2 * (y * y + z * z);
	return Math.atan2(siny_cosp, cosy_cosp);
}

/**
 * Wrap an arbitrary radian value into the canonical `(-π, π]` range.
 * Kept inline (not exported) — callers should always store already-
 * normalized values.
 */
function wrapPi(a: number): number {
	// Fast path: most inputs are already in range.
	if (a > -Math.PI && a <= Math.PI) return a;
	const twoPi = 2 * Math.PI;
	let r = a - twoPi * Math.floor((a + Math.PI) / twoPi);
	// `Math.floor` on exact -π gives r = π; keep the (-π, π] convention.
	if (r <= -Math.PI) r += twoPi;
	return r;
}

/**
 * Shortest-arc linear interpolation between two angles. Handles the
 * ±π wraparound: interpolating `(3.10, -3.10, 0.5)` returns `≈ π`
 * (0.02 rad away) rather than `≈ 0` (Euclidean midpoint).
 */
export function lerpAngle(a: number, b: number, u: number): number {
	const diff = wrapPi(b - a);
	return wrapPi(a + diff * u);
}

/**
 * Convert quaternion samples into clip-local heading samples.
 *
 * `originUs` MUST match the origin used by `projectTrack` so the two
 * tracks share a timeline. `MapLibreView` reads
 * `ProjectedTrack.originUs` and threads it through.
 *
 * Filtering matches the GPS projection contract:
 *   - Non-finite quaternion components drop the sample.
 *   - A zero quaternion (norm ≈ 0) drops the sample — the yaw is
 *     undefined and would propagate NaN into the display.
 *
 * Sort order: telemetry-parser emits IMU/CORI in monotonic timestamp
 * order. We don't re-sort — a mis-ordered stream is a parser bug we
 * want to surface, not hide.
 */
export function projectHeading(
	quats: readonly QuaternionSample[],
	originUs: number,
): ProjectedHeading {
	if (quats.length === 0) {
		return { samples: [], originUs };
	}
	const samples: HeadingSample[] = [];
	for (let i = 0; i < quats.length; i++) {
		const q = quats[i];
		if (
			!Number.isFinite(q.w) ||
			!Number.isFinite(q.x) ||
			!Number.isFinite(q.y) ||
			!Number.isFinite(q.z)
		) {
			continue;
		}
		const norm2 = q.w * q.w + q.x * q.x + q.y * q.y + q.z * q.z;
		if (norm2 < 1e-12) continue;
		// Negate to convert math (CCW-positive) to compass (CW-positive).
		// After this flip, `yawRad` fed straight into CSS
		// `transform: rotate(${yawRad}rad)` rotates the SVG cone
		// clockwise on the map, matching intuitive N-E-S-W bearing.
		const yawRad = wrapPi(-quatToYawRad(q));
		samples.push({
			t_ticks: (q.timestamp_us - originUs) * TICKS_PER_MICROSECOND,
			yawRad,
		});
	}
	return { samples, originUs };
}

/**
 * Locate the heading sample at clip-local time `t_ticks`. Returns
 * `null` only when the track is empty (defensive; the map view gates
 * on this before calling).
 *
 * Interpolation uses `lerpAngle` for shortest-arc semantics — critical
 * around the ±π seam where a naive lerp would swing the arrow through
 * 355° instead of 5°.
 */
export function headingAtLocalTime(
	heading: ProjectedHeading,
	t_ticks: number,
): number | null {
	const samples = heading.samples;
	const n = samples.length;
	if (n === 0) return null;

	if (t_ticks <= samples[0].t_ticks) return samples[0].yawRad;
	const last = samples[n - 1];
	if (t_ticks >= last.t_ticks) return last.yawRad;

	let lo = 0;
	let hi = n;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (samples[mid].t_ticks > t_ticks) hi = mid;
		else lo = mid + 1;
	}
	const before = samples[lo - 1];
	const after = samples[lo];
	const span = after.t_ticks - before.t_ticks;
	const u = span > 0 ? (t_ticks - before.t_ticks) / span : 0;
	return lerpAngle(before.yawRad, after.yawRad, u);
}

/**
 * Great-circle initial bearing from point A to point B, in radians.
 * 0 = geographic north, positive = east (clockwise). Uses the
 * spherical formula — accurate to sub-degree over any distance a
 * clip could plausibly cover.
 */
export function bearingRad(
	lat1: number,
	lon1: number,
	lat2: number,
	lon2: number,
): number {
	const toRad = Math.PI / 180;
	const φ1 = lat1 * toRad;
	const φ2 = lat2 * toRad;
	const Δλ = (lon2 - lon1) * toRad;
	const y = Math.sin(Δλ) * Math.cos(φ2);
	const x =
		Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
	return Math.atan2(y, x);
}

/**
 * Derive a per-clip north offset (radians) that rotates every raw yaw
 * so the arrow points toward true north on the map.
 *
 * Why it's needed
 * ---------------
 * GoPro `CORI` / `IORI` quaternions are anchored to the sensor's
 * initial orientation at record start, not to magnetic or geographic
 * north. Without calibration a north-facing walk shows an arrow
 * pointing at whatever direction the camera happened to face on
 * boot — usually wrong, always confusing.
 *
 * Algorithm
 * ---------
 * The camera is (almost always) roughly aligned with the direction
 * of travel for the opening seconds — you don't record footage
 * pointed sideways. So:
 *
 *   1. Take the first `windowSec` seconds of GPS motion.
 *   2. Compute the great-circle bearing from the first sample to the
 *      last sample inside the window. That's the geographic direction
 *      of travel over the window, in compass radians.
 *   3. Read the raw camera yaw at the start of the window from
 *      `ProjectedHeading`.
 *   4. `northOffsetRad = travelBearing - startYaw`. Adding this to
 *      every raw yaw rotates the whole track so travel-direction
 *      lines up with the camera's forward at t=0.
 *
 * Failure modes
 * -------------
 *   - Total travel distance below `minMoveMeters`: the "direction of
 *     travel" is noise. Returns 0 so the arrow at least stays
 *     consistent with the raw sensor frame; the user gets a hint via
 *     the returned `confident` flag.
 *   - No heading samples in the window: also returns 0. Same story.
 *
 * The offset is a single scalar per clip. Playback applies it live;
 * no re-projection needed.
 */
export interface NorthOffset {
	readonly offsetRad: number;
	/** `true` when the calibration window had meaningful GPS motion. */
	readonly confident: boolean;
}

/**
 * Kilometers-per-degree at the equator is ~111 km; the linearised
 * distance we compute below is only used for a "did the camera move
 * enough to trust the bearing" gate, so this rule-of-thumb is fine.
 */
const METERS_PER_DEG_LAT = 111_320;

export function computeNorthOffset(
	track: {
		readonly samples: readonly {
			readonly t_ticks: number;
			readonly lat: number;
			readonly lon: number;
			/** Lost-fix rows are skipped even though they keep a timeline slot. */
			readonly isAcquired?: boolean;
		}[];
	},
	heading: ProjectedHeading,
	options: { windowSec?: number; minMoveMeters?: number } = {},
): NorthOffset {
	const windowSec = options.windowSec ?? 3;
	const minMoveMeters = options.minMoveMeters ?? 5;

	if (track.samples.length < 2 || heading.samples.length === 0) {
		return { offsetRad: 0, confident: false };
	}

	const windowTicks = windowSec * 120_000;
	// Calibrate only against samples that carry a real position: an
	// unlocked row, a non-finite coordinate, or the (0, 0) pre-lock
	// sentinel would otherwise be mistaken for "the camera stayed put"
	// or, worse, fabricate a bearing toward Null Island.
	const valid = track.samples.filter(
		(sample) =>
			sample.isAcquired !== false &&
			Number.isFinite(sample.lat) &&
			Number.isFinite(sample.lon) &&
			!(sample.lat === 0 && sample.lon === 0),
	);
	if (valid.length < 2) return { offsetRad: 0, confident: false };
	const start = valid[0];
	// Find the last sample inside the calibration window; fall back to
	// the final sample if the clip is shorter than `windowSec`.
	let endIdx = valid.length - 1;
	for (let i = 1; i < valid.length; i++) {
		if (valid[i].t_ticks - start.t_ticks > windowTicks) {
			endIdx = i - 1;
			break;
		}
	}
	const end = valid[endIdx];

	// Cheap flat-earth distance is enough to detect a stationary opener.
	const dLat = (end.lat - start.lat) * METERS_PER_DEG_LAT;
	const dLon =
		(end.lon - start.lon) *
		METERS_PER_DEG_LAT *
		Math.cos((start.lat * Math.PI) / 180);
	const distM = Math.hypot(dLat, dLon);
	if (distM < minMoveMeters) {
		return { offsetRad: 0, confident: false };
	}

	const travelBearing = bearingRad(start.lat, start.lon, end.lat, end.lon);
	const startYaw = headingAtLocalTime(heading, start.t_ticks) ?? 0;
	const offsetRad = wrapPi(travelBearing - startYaw);
	return { offsetRad, confident: true };
}
