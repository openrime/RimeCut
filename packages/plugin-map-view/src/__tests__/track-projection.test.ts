import { describe, expect, it } from "bun:test";
import type { GpsPoint } from "@rimecut/media-telemetry";
import {
	projectTrack,
	filterTrackByDop,
	computeAverageDop,
	resolvePositionMarker,
	toGeoJsonLine,
	bboxToLngLatBounds,
	lerpSample,
	sampleAtLocalTime,
	isDegenerateBbox,
	webMercatorProject,
	projectTrackToCanvas,
	type TrackSample,
} from "../track-projection";

// See `packages/plugin-map-view/src/track-projection.ts` — this constant is
// the ticks/µs ratio derived from TICKS_PER_SECOND=120_000. Duplicated here
// (not imported) so the test never falls out of sync silently.
const TICKS_PER_US = 120_000 / 1_000_000; // 0.12

function gps(
	timestamp_us: number,
	lat: number,
	lon: number,
	alt = 0,
	speed?: number,
	dop?: number,
): GpsPoint {
	return { timestamp_us, lat, lon, alt, speed, dop };
}

describe("projectTrack", () => {
	it("throws on empty input (caller must gate)", () => {
		expect(() => projectTrack([])).toThrow(/at least one sample/);
	});

	it("normalizes t_ticks so the first sample is at 0", () => {
		const track = projectTrack([
			gps(1_000_000, 45, -75),
			gps(1_500_000, 45.001, -75.001),
			gps(2_000_000, 45.002, -75.002),
		]);
		expect(track.samples[0].t_ticks).toBe(0);
		expect(track.samples[1].t_ticks).toBeCloseTo(500_000 * TICKS_PER_US, 6);
		expect(track.samples[2].t_ticks).toBeCloseTo(1_000_000 * TICKS_PER_US, 6);
	});

	it("carries lat/lon/alt verbatim", () => {
		const track = projectTrack([gps(0, 45.5, -75.3, 152.7)]);
		expect(track.samples[0].lat).toBe(45.5);
		expect(track.samples[0].lon).toBe(-75.3);
		expect(track.samples[0].alt).toBe(152.7);
	});

	it("preserves speed when present, leaves undefined otherwise", () => {
		const track = projectTrack([
			gps(0, 45, -75, 0, 6.5),
			gps(1_000_000, 45, -75, 0), // no speed field
		]);
		expect(track.samples[0].speedMps).toBe(6.5);
		expect(track.samples[1].speedMps).toBeUndefined();
	});

	it("computes bbox as axis-aligned min/max", () => {
		const track = projectTrack([
			gps(0, 45.0, -75.0),
			gps(1_000_000, 45.1, -74.8),
			gps(2_000_000, 44.9, -75.2),
		]);
		expect(track.bbox).toEqual({
			minLat: 44.9,
			maxLat: 45.1,
			minLon: -75.2,
			maxLon: -74.8,
		});
	});

	it("keeps lat=lon=0 sentinel rows but flags them isAcquired:false", () => {
		// Under sampling-rate-driven indexing, the pre-lock sentinel
		// occupies its timeline slot so the marker doesn't shift ahead
		// by lock delay. Sample IS kept; display code skips it.
		const track = projectTrack([
			gps(0, 0, 0), // pre-lock sentinel
			gps(500_000, 0, 0),
			gps(1_000_000, 45.5, -75.3),
			gps(1_500_000, 45.6, -75.2),
		]);
		expect(track.samples).toHaveLength(4);
		expect(track.samples[0].isAcquired).toBe(false);
		expect(track.samples[1].isAcquired).toBe(false);
		expect(track.samples[2].isAcquired).toBe(true);
		expect(track.samples[3].isAcquired).toBe(true);
		// bbox reflects only acquired coords — critical for MapLibre fitBounds.
		expect(track.bbox).toEqual({
			minLat: 45.5,
			maxLat: 45.6,
			minLon: -75.3,
			maxLon: -75.2,
		});
	});

	it("sorts GPMF chunk-interleaved samples by timestamp before projecting", () => {
		// GoPro multi-chunk MP4s interleave GPS5/GPS9 chunks in file order;
		// the parsed array can arrive as 1s,2s,5s,3s,4s. Dropping regressions
		// (the old behavior) leaves 1,2,5,4 — the polyline zigzags across
		// the map. Projection must restore chronological order instead.
		const track = projectTrack([
			gps(1_000_000, 45.0, -75.0),
			gps(2_000_000, 45.001, -75.001),
			gps(5_000_000, 45.004, -75.004),
			gps(3_000_000, 45.002, -75.002),
			gps(4_000_000, 45.003, -75.003),
		]);
		expect(track.samples.map((s) => s.lat)).toEqual([
			45.0, 45.001, 45.002, 45.003, 45.004,
		]);
		const line = toGeoJsonLine(track);
		const lats = (line.geometry.coordinates as [number, number][]).map(
			(c) => c[1],
		);
		expect(lats).toEqual([45.0, 45.001, 45.002, 45.003, 45.004]);
	});

	it("drops non-finite coordinate rows", () => {
		const track = projectTrack([
			gps(0, Number.NaN, -75),
			gps(500_000, 45, Number.POSITIVE_INFINITY),
			gps(1_000_000, 45.5, -75.3),
		]);
		expect(track.samples).toHaveLength(1);
		expect(track.samples[0].lat).toBe(45.5);
	});

	it("throws when every row has non-finite coords or timestamp regression", () => {
		// Sentinel rows are now kept; only actual parser corruption
		// (NaN / infinite lat|lon|timestamp, or duplicate timestamp)
		// triggers the empty-track error path.
		expect(() =>
			projectTrack([gps(0, Number.NaN, 0), gps(500_000, Number.NaN, 0)]),
		).toThrow(/degenerate|no lock|corrupt/i);
	});

	it("anchors t_ticks=0 to the first raw sample", () => {
		// Critical for playhead sync: `origin_us = gps[0].timestamp_us`
		// and every subsequent `t_ticks` is a delta from there.
		// Sampling-rate indexing (see `computeCurrentSampleAt`) uses
		// this to convert playhead ticks → seconds → sample index.
		const track = projectTrack([
			gps(0, 0, 0), // kept, unlocked
			gps(2_000_000, 45, -75),
			gps(3_000_000, 45.001, -75.001),
		]);
		expect(track.samples[0].t_ticks).toBe(0);
		expect(track.samples[1].t_ticks).toBeCloseTo(240_000, 6);
		expect(track.samples[2].t_ticks).toBeCloseTo(360_000, 6);
	});

	it("keeps corrupt regressed rows in sorted order instead of dropping them", () => {
		// Corrupt GPMF row can emit `secs_ms` from the previous minute:
		// its unix_timestamp goes backwards relative to file order. The
		// old behavior dropped such rows, which discards real GPS from
		// chunk-interleaved recordings; sorting restores the correct slot.
		// `samples[]` must stay strictly monotonic for the binary search
		// inside `sampleAtLocalTime`.
		const track = projectTrack([
			gps(0, 45.0, -75.0),
			gps(1_000_000, 45.01, -75.01),
			gps(500_000, 45.5, -75.5), // out of order, not corrupt
			gps(2_000_000, 45.02, -75.02),
		]);
		expect(track.samples).toHaveLength(4);
		expect(track.samples.map((s) => s.lat)).toEqual([45.0, 45.5, 45.01, 45.02]);
		// Timeline stays strictly increasing for binary search.
		for (let i = 1; i < track.samples.length; i++) {
			expect(track.samples[i].t_ticks).toBeGreaterThan(
				track.samples[i - 1].t_ticks,
			);
		}
	});
});

describe("toGeoJsonLine", () => {
	it("emits a LineString Feature with [lon, lat] tuples", () => {
		const track = projectTrack([gps(0, 45, -75), gps(1_000_000, 46, -76)]);
		const feature = toGeoJsonLine(track);
		expect(feature.type).toBe("Feature");
		expect(feature.geometry.type).toBe("LineString");
		expect(feature.geometry.coordinates).toEqual([
			[-75, 45],
			[-76, 46],
		]);
	});

	it("emits an empty coordinates array when the track has one sample", () => {
		// GeoJSON LineString technically needs 2 points, but MapLibre
		// tolerates a 1-point LineString as "invisible" — our happy path
		// still hands off cleanly.
		const track = projectTrack([gps(0, 45, -75)]);
		const feature = toGeoJsonLine(track);
		expect(feature.geometry.coordinates).toEqual([[-75, 45]]);
	});
});

describe("bboxToLngLatBounds", () => {
	it("packs to [[west, south], [east, north]] convention", () => {
		const bounds = bboxToLngLatBounds({
			minLat: 44.9,
			maxLat: 45.1,
			minLon: -75.2,
			maxLon: -74.8,
		});
		expect(bounds).toEqual([
			[-75.2, 44.9], // SW
			[-74.8, 45.1], // NE
		]);
	});
});

describe("lerpSample", () => {
	const a: TrackSample = {
		t_ticks: 0,
		lat: 0,
		lon: 0,
		alt: 0,
		speedMps: 10,
	};
	const b: TrackSample = {
		t_ticks: 1000,
		lat: 10,
		lon: 20,
		alt: 100,
		speedMps: 20,
	};

	it("returns endpoint values at t = a or t = b", () => {
		expect(lerpSample(a, b, 0)).toMatchObject({
			lat: 0,
			lon: 0,
			alt: 0,
			speedMps: 10,
		});
		expect(lerpSample(a, b, 1000)).toMatchObject({
			lat: 10,
			lon: 20,
			alt: 100,
			speedMps: 20,
		});
	});

	it("interpolates at the midpoint", () => {
		const mid = lerpSample(a, b, 500);
		expect(mid.lat).toBeCloseTo(5, 9);
		expect(mid.lon).toBeCloseTo(10, 9);
		expect(mid.alt).toBeCloseTo(50, 9);
		expect(mid.speedMps).toBeCloseTo(15, 9);
	});

	it("collapses to `a` when the two samples share a timestamp", () => {
		const zeroSpan: TrackSample = { ...b, t_ticks: 0 };
		const out = lerpSample(a, zeroSpan, 0);
		// Undefined behavior mathematically; the implementation choice is
		// "u = 0 when span = 0" → returns `a` component-wise. Regression
		// guard so a change to this behavior surfaces here.
		expect(out.lat).toBe(0);
		expect(out.lon).toBe(0);
	});

	it("carries a defined speed when only one endpoint has one", () => {
		const noSpeedB: TrackSample = { ...b, speedMps: undefined };
		const mid = lerpSample(a, noSpeedB, 500);
		expect(mid.speedMps).toBe(10); // falls back to a's
	});
});

describe("sampleAtLocalTime", () => {
	const samples: TrackSample[] = [
		{
			t_ticks: 0,
			lat: 0,
			lon: 0,
			alt: 0,
			speedMps: 5,
			dop: undefined,
			isAcquired: true,
		},
		{
			t_ticks: 1000,
			lat: 10,
			lon: 10,
			alt: 100,
			speedMps: 10,
			dop: undefined,
			isAcquired: true,
		},
		{
			t_ticks: 2000,
			lat: 20,
			lon: 20,
			alt: 200,
			speedMps: 15,
			dop: undefined,
			isAcquired: true,
		},
		{
			t_ticks: 3000,
			lat: 30,
			lon: 30,
			alt: 300,
			speedMps: 20,
			dop: undefined,
			isAcquired: true,
		},
	];
	const track = {
		samples,
		bbox: { minLat: 0, maxLat: 30, minLon: 0, maxLon: 30 },
		originUs: 0,
	};

	it("returns the first sample when t is before the track", () => {
		expect(sampleAtLocalTime(track, -100)).toBe(samples[0]);
	});

	it("returns the last sample when t is after the track", () => {
		expect(sampleAtLocalTime(track, 5000)).toBe(samples[3]);
	});

	it("returns exact endpoint match at t = 0", () => {
		expect(sampleAtLocalTime(track, 0)).toBe(samples[0]);
	});

	it("interpolates between the two bracketing samples", () => {
		const s = sampleAtLocalTime(track, 1500);
		if (!s) throw new Error("expected interpolated sample");
		expect(s.lat).toBeCloseTo(15, 9);
		expect(s.lon).toBeCloseTo(15, 9);
	});

	it("uses binary search — result correct at boundary indices", () => {
		// Regression guard: an off-by-one in the `hi = mid` update would
		// misroute the query at exactly the upper-bound sample time.
		const s = sampleAtLocalTime(track, 2000);
		if (!s) throw new Error("expected boundary sample");
		expect(s.lat).toBe(20);
		expect(s.lon).toBe(20);
	});
});

describe("isDegenerateBbox", () => {
	it("returns true when both spans are below the 1e-6 threshold", () => {
		expect(
			isDegenerateBbox({
				minLat: 45.0,
				maxLat: 45.0,
				minLon: -75.0,
				maxLon: -75.0,
			}),
		).toBe(true);
	});

	it("returns true for jitter below the threshold", () => {
		expect(
			isDegenerateBbox({
				minLat: 45.0,
				maxLat: 45.0 + 5e-7,
				minLon: -75.0,
				maxLon: -75.0 + 5e-7,
			}),
		).toBe(true);
	});

	it("returns false when either span exceeds the threshold", () => {
		expect(
			isDegenerateBbox({
				minLat: 45.0,
				maxLat: 45.0 + 1e-4,
				minLon: -75.0,
				maxLon: -75.0,
			}),
		).toBe(false);
		expect(
			isDegenerateBbox({
				minLat: 45.0,
				maxLat: 45.0,
				minLon: -75.0,
				maxLon: -75.0 + 1e-4,
			}),
		).toBe(false);
	});

	it("returns false for a normal driving track", () => {
		expect(
			isDegenerateBbox({
				minLat: 44.9,
				maxLat: 45.1,
				minLon: -75.2,
				maxLon: -74.8,
			}),
		).toBe(false);
	});
});

describe("webMercatorProject", () => {
	it("maps lon = -180° → x = 0, lon = 180° → x = 1", () => {
		expect(webMercatorProject(-180, 0).x).toBeCloseTo(0, 9);
		expect(webMercatorProject(180, 0).x).toBeCloseTo(1, 9);
	});

	it("maps equator to y = 0.5", () => {
		expect(webMercatorProject(0, 0).y).toBeCloseTo(0.5, 9);
	});

	it("maps positive lat above the equator (smaller y = further north)", () => {
		const at45 = webMercatorProject(0, 45).y;
		const at60 = webMercatorProject(0, 60).y;
		expect(at45).toBeLessThan(0.5);
		expect(at60).toBeLessThan(at45); // 60°N is further north than 45°N
	});

	it("clamps at the Web Mercator poles (~±85.05°)", () => {
		const north = webMercatorProject(0, 89);
		const northCap = webMercatorProject(0, 85.05);
		// The clamp keeps y finite and roughly matches the cap latitude.
		expect(Number.isFinite(north.y)).toBe(true);
		expect(north.y).toBeCloseTo(northCap.y, 3);
	});
});

describe("projectTrackToCanvas", () => {
	const straightTrack = {
		samples: [
			{ t_ticks: 0, lat: 45.0, lon: -75.0, alt: 0, speedMps: undefined },
			{ t_ticks: 1000, lat: 45.0, lon: -74.5, alt: 0, speedMps: undefined },
			{ t_ticks: 2000, lat: 45.0, lon: -74.0, alt: 0, speedMps: undefined },
		] as TrackSample[],
		bbox: { minLat: 45.0, maxLat: 45.0, minLon: -75.0, maxLon: -74.0 },
	};

	// Zero-span in lat → projectTrackToCanvas guards this in production:
	// the `dy <= 0` branch returns null. So we test a normal 2-D track.
	const normalTrack = {
		samples: [
			{ t_ticks: 0, lat: 45.0, lon: -75.0, alt: 0, speedMps: undefined },
			{ t_ticks: 500, lat: 45.05, lon: -74.95, alt: 0, speedMps: undefined },
			{ t_ticks: 1000, lat: 45.1, lon: -74.9, alt: 0, speedMps: undefined },
		] as TrackSample[],
		bbox: { minLat: 45.0, maxLat: 45.1, minLon: -75.0, maxLon: -74.9 },
	};

	it("returns null for a degenerate bbox", () => {
		const degenerate = {
			samples: [
				{ t_ticks: 0, lat: 45, lon: -75, alt: 0, speedMps: undefined },
			] as TrackSample[],
			bbox: { minLat: 45, maxLat: 45, minLon: -75, maxLon: -75 },
		};
		expect(
			projectTrackToCanvas(degenerate, { width: 320, height: 240 }),
		).toBeNull();
	});

	it("returns null for a horizontal-only bbox (zero lat span)", () => {
		// projectTrackToCanvas needs both dimensions non-zero to compute
		// a scale — a zero-height bbox cannot be fit into the viewport.
		expect(
			projectTrackToCanvas(straightTrack, { width: 320, height: 240 }),
		).toBeNull();
	});

	it("produces one polyline point per sample for non-degenerate tracks", () => {
		const out = projectTrackToCanvas(normalTrack, {
			width: 320,
			height: 240,
		});
		expect(out).not.toBeNull();
		expect(out?.polyline).toHaveLength(3);
	});

	it("respects the padding — endpoints land inside [padding, size - padding]", () => {
		const out = projectTrackToCanvas(normalTrack, {
			width: 320,
			height: 240,
			padding: 20,
		});
		expect(out).not.toBeNull();
		if (!out) throw new Error("expected canvas projection");
		for (const p of out.polyline) {
			expect(p.x).toBeGreaterThanOrEqual(20 - 1e-6);
			expect(p.x).toBeLessThanOrEqual(300 + 1e-6);
			expect(p.y).toBeGreaterThanOrEqual(20 - 1e-6);
			expect(p.y).toBeLessThanOrEqual(220 + 1e-6);
		}
	});

	it("mapSample matches polyline for track samples (round-trip identity)", () => {
		const out = projectTrackToCanvas(normalTrack, {
			width: 320,
			height: 240,
		});
		if (!out) throw new Error("expected canvas projection");
		for (let i = 0; i < normalTrack.samples.length; i++) {
			const src = normalTrack.samples[i];
			const via = out.mapSample(src.lon, src.lat);
			expect(via.x).toBeCloseTo(out.polyline[i].x, 9);
			expect(via.y).toBeCloseTo(out.polyline[i].y, 9);
		}
	});
});

describe("filterTrackByDop", () => {
	// Base track with mixed DOPs. Anchoring t_ticks in the raw source
	// so tests can also check the display filter never disturbs the
	// timeline correspondence.
	const base = projectTrack([
		gps(0, 45.0, -75.0, 0, undefined, 1.0), // clean
		gps(1_000_000, 45.01, -75.01, 0, undefined, 8.0), // dirty
		gps(2_000_000, 45.02, -75.02, 0, undefined, 1.5), // clean
		gps(3_000_000, 45.03, -75.03, 0, undefined, 15.0), // very dirty
	]);

	it("returns the input unchanged when maxDop is undefined", () => {
		expect(filterTrackByDop(base, undefined)).toBe(base);
	});

	it("drops samples above the threshold, keeps others verbatim", () => {
		const filtered = filterTrackByDop(base, 5);
		if (!filtered) throw new Error("expected filtered track");
		expect(filtered.samples).toHaveLength(2);
		expect(filtered.samples[0].dop).toBe(1.0);
		expect(filtered.samples[1].dop).toBe(1.5);
	});

	it("preserves timeline (t_ticks) so display and locator stay aligned", () => {
		// This is the core sync guarantee. Filtering must never rescale
		// t_ticks — the marker (indexing the unfiltered track) and the
		// polyline (indexing the filtered track) must agree on which
		// timeline moment each sample represents.
		const filtered = filterTrackByDop(base, 5);
		if (!filtered) throw new Error("expected filtered track");
		expect(filtered.samples[0].t_ticks).toBe(base.samples[0].t_ticks);
		expect(filtered.samples[1].t_ticks).toBe(base.samples[2].t_ticks);
		expect(filtered.originUs).toBe(base.originUs);
	});

	it("keeps samples with undefined dop (GPS5 / CAMM legacy)", () => {
		const legacy = projectTrack([
			gps(0, 45.0, -75.0, 0, undefined, undefined),
			gps(1_000_000, 45.01, -75.01, 0, undefined, undefined),
		]);
		const filtered = filterTrackByDop(legacy, 0.5);
		if (!filtered) throw new Error("expected filtered track");
		expect(filtered.samples).toHaveLength(2);
	});

	it("recomputes bbox to match the filtered subset", () => {
		// After dropping the middle high-DOP row, the bbox should
		// span only the surviving lat/lon extents (45.0-45.02).
		const filtered = filterTrackByDop(base, 5);
		if (!filtered) throw new Error("expected filtered track");
		expect(filtered.bbox.minLat).toBeCloseTo(45.0, 9);
		expect(filtered.bbox.maxLat).toBeCloseTo(45.02, 9);
	});

	it("returns null when every sample fails the threshold", () => {
		const filtered = filterTrackByDop(base, 0.1);
		expect(filtered).toBeNull();
	});
});

describe("computeAverageDop", () => {
	it("averages across samples that carry a DOP", () => {
		const track = projectTrack([
			gps(0, 45.0, -75.0, 0, undefined, 1.0),
			gps(1_000_000, 45.01, -75.01, 0, undefined, 3.0),
			gps(2_000_000, 45.02, -75.02, 0, undefined, 2.0),
		]);
		expect(computeAverageDop(track)).toBeCloseTo(2.0, 9);
	});

	it("returns undefined when no sample carries DOP", () => {
		const legacy = projectTrack([
			gps(0, 45.0, -75.0, 0, undefined, undefined),
			gps(1_000_000, 45.01, -75.01, 0, undefined, undefined),
		]);
		expect(computeAverageDop(legacy)).toBeUndefined();
	});

	it("ignores samples without DOP but still averages the rest", () => {
		// Mixed source: fork's monotonic filter accepted rows with and
		// without DOP; the average should reflect only the rows that
		// actually reported one.
		const mixed = projectTrack([
			gps(0, 45.0, -75.0, 0, undefined, 2.0),
			gps(1_000_000, 45.01, -75.01, 0, undefined, undefined),
			gps(2_000_000, 45.02, -75.02, 0, undefined, 4.0),
		]);
		expect(computeAverageDop(mixed)).toBeCloseTo(3.0, 9);
	});
});

describe("projectTrack & sampleAtLocalTime — GNSS timing & state handling", () => {
	it("delayedGPS5s — source-video preserves delayed first sample and returns null position before first sample", () => {
		const raw = [
			gps(5_000_000, 22.5, 113.9, -3.9, 4.7),
			gps(6_000_000, 22.501, 113.901, -3.8, 4.8),
			gps(7_000_000, 22.502, 113.902, -3.7, 5.0),
		];
		const track = projectTrack(raw, { timeBase: "source-video" });
		expect(track.originUs).toBe(0);
		expect(track.timeBase).toBe("source-video");
		// 5 seconds = 5 * 120_000 = 600_000 ticks
		expect(track.samples[0]?.t_ticks).toBe(600_000);

		// Before first sample (e.g. 2s = 240_000 ticks), must NOT fake valid position
		expect(sampleAtLocalTime(track, 0)).toBeNull();
		expect(sampleAtLocalTime(track, 240_000)).toBeNull();
		expect(sampleAtLocalTime(track, 599_999)).toBeNull();

		// At or after first sample, returns valid position
		const s5 = sampleAtLocalTime(track, 600_000);
		expect(s5).not.toBeNull();
		expect(s5?.lat).toBeCloseTo(22.5, 6);
		expect(s5?.lon).toBeCloseTo(113.9, 6);
	});

	it("repeatedheld states — preserves held states across multiple frames", () => {
		// 4 consecutive frames holding same coordinate with advancing timestamps
		const raw = [
			gps(0, 22.5, 113.9, 10, 3.0),
			gps(33_333, 22.5, 113.9, 10, 3.0),
			gps(66_666, 22.5, 113.9, 10, 3.0),
			gps(100_000, 22.5, 113.9, 10, 3.0),
			gps(1_000_000, 22.51, 113.91, 12, 5.0),
		];
		const track = projectTrack(raw, { timeBase: "source-video" });
		expect(track.samples).toHaveLength(5);
		const mid = sampleAtLocalTime(track, 50_000 * (120_000 / 1_000_000));
		expect(mid?.lat).toBeCloseTo(22.5, 6);
		expect(mid?.speedMps).toBe(3.0);
	});

	it("lossfix — holds last fix and skips unacquired coordinates in display and sampling", () => {
		const raw = [
			gps(0, 22.5, 113.9, 10, 5.0),
			gps(1_000_000, 0, 0, 0, undefined), // unacquired lost fix
			gps(2_000_000, 22.52, 113.92, 12, 6.0),
		];
		const track = projectTrack(raw);
		// GeoJSON display line drops unacquired point (no line to Null Island)
		const line = toGeoJsonLine(track);
		expect(line.geometry.coordinates).toHaveLength(2);
		expect(line.geometry.coordinates[0]).toEqual([113.9, 22.5]);
		expect(line.geometry.coordinates[1]).toEqual([113.92, 22.52]);

		// During the lost-fix interval, sampleAtLocalTime holds last valid fix
		const lostSample = sampleAtLocalTime(track, 1_000_000 * 0.12);
		expect(lostSample?.lat).toBe(22.5);
		expect(lostSample?.lon).toBe(113.9);
	});

	it("0speed — stationary zero speed is preserved verbatim in track samples", () => {
		const raw = [
			gps(0, 22.5, 113.9, 10, 0.0),
			gps(1_000_000, 22.5, 113.9, 10, 0.0),
		];
		const track = projectTrack(raw);
		expect(track.samples[0]?.speedMps).toBe(0.0);
		expect(track.samples[1]?.speedMps).toBe(0.0);
	});

	it("epoch compatibility — unmarked GPS retains epoch firstpoint subtraction to t_ticks 0", () => {
		const epochUs = 1_700_000_000 * 1_000_000;
		const raw = [
			gps(epochUs, 45.0, -75.0, 100),
			gps(epochUs + 1_000_000, 45.01, -75.01, 101),
			gps(epochUs + 2_000_000, 45.02, -75.02, 102),
		];
		const track = projectTrack(raw); // no options
		expect(track.originUs).toBe(epochUs);
		expect(track.samples[0]?.t_ticks).toBe(0);
		expect(track.samples[1]?.t_ticks).toBe(120_000);
		expect(track.samples[2]?.t_ticks).toBe(240_000);
		expect(sampleAtLocalTime(track, 0)?.lat).toBe(45.0);
	});

	it("delayedGPS5s — marker policy hides before the first fix and restores after a backwards seek", () => {
		const raw = [
			gps(5_000_000, 22.5, 113.9, -3.9, 4.7),
			gps(6_000_000, 22.501, 113.901, -3.8, 4.8),
		];
		const track = projectTrack(raw, { timeBase: "source-video" });

		// No fix yet: the marker must be hidden, not parked at the future
		// 5 s position.
		expect(resolvePositionMarker(null)).toEqual({ visible: false });
		expect(resolvePositionMarker(sampleAtLocalTime(track, 300_000))).toEqual({
			visible: false,
		});

		// At / after the first fix the pip shows the sampled position and a
		// backwards seek into the pre-fix window hides it again before the
		// next valid sample restores it.
		expect(resolvePositionMarker(sampleAtLocalTime(track, 600_000))).toEqual({
			visible: true,
			lon: 113.9,
			lat: 22.5,
		});
		expect(resolvePositionMarker(sampleAtLocalTime(track, 720_000))).toEqual({
			visible: true,
			lon: 113.901,
			lat: 22.501,
		});
		expect(resolvePositionMarker(sampleAtLocalTime(track, 599_999))).toEqual({
			visible: false,
		});
		expect(
			resolvePositionMarker(sampleAtLocalTime(track, 600_000)).visible,
		).toBe(true);
	});

	it("nonuniform timing — projects and interpolates non-uniform intervals", () => {
		const raw = [
			gps(0, 10.0, 20.0, 0),
			gps(500_000, 10.5, 20.5, 5), // +0.5s
			gps(2_000_000, 12.0, 22.0, 20), // +1.5s
		];
		const track = projectTrack(raw, { timeBase: "source-video" });
		// 0.5s = 60_000 ticks, 2.0s = 240_000 ticks
		expect(track.samples[1]?.t_ticks).toBe(60_000);
		expect(track.samples[2]?.t_ticks).toBe(240_000);

		// Interpolate at 1.25s (halfway between 0.5s and 2.0s) = 150_000 ticks
		const s = sampleAtLocalTime(track, 150_000);
		expect(s?.lat).toBeCloseTo(11.25, 6);
		expect(s?.lon).toBeCloseTo(21.25, 6);
		expect(s?.alt).toBeCloseTo(12.5, 6);
	});
});
