import { describe, expect, test } from "bun:test";
import {
	deriveTelemetryChannels,
	quatToYawDeg,
	sampleChannel,
	type GaugeChannel,
} from "../channels";
import type { MediaTelemetry } from "../types";

const US = 1_000_000;

function gpsPoint(args: {
	t: number;
	lat?: number;
	lon?: number;
	alt?: number;
	speed?: number;
	isAcquired?: boolean;
}) {
	return {
		timestamp_us: args.t * US,
		lat: args.lat ?? 0,
		lon: args.lon ?? 0,
		alt: args.alt ?? 0,
		speed: args.speed,
		isAcquired: args.isAcquired ?? true,
	};
}

function findChannel(channels: GaugeChannel[], id: string): GaugeChannel {
	const ch = channels.find((c) => c.id === id);
	if (!ch) throw new Error(`channel not found: ${id}`);
	return ch;
}

describe("deriveTelemetryChannels — speed", () => {
	test("passes through gps speeds in m/s preserving NaN gaps", () => {
		const telemetry: MediaTelemetry = {
			gps: [
				gpsPoint({ t: 0, speed: 3.2 }),
				gpsPoint({ t: 1, speed: Number.NaN }),
				gpsPoint({ t: 2, speed: 5.1 }),
			],
			gpsSamplingRateHz: 1,
		};
		const speed = findChannel(deriveTelemetryChannels({ telemetry }), "speed");
		expect(speed?.kind).toBe("scalar");
		expect(speed?.source).toBe("telemetry");
		expect(speed?.unit).toBe("m/s");
		expect(speed?.samplingRateHz).toBe(1);
		const values = Array.from(speed?.values ?? []);
		expect(values[0]).toBeCloseTo(3.2);
		expect(Number.isNaN(values[1] ?? 0)).toBe(true);
		expect(values[2]).toBeCloseTo(5.1);
	});

	test("derives speed by finite differencing when speed field is missing", () => {
		// Two points 1 s apart, 5 m apart horizontally, alt constant.
		// Equator/meridian: 1 deg lat = 111195 m. Use small delta.
		const dLat = 5 / 111_195;
		const telemetry: MediaTelemetry = {
			gps: [gpsPoint({ t: 0 }), gpsPoint({ t: 1, lat: dLat })],
			gpsSamplingRateHz: 1,
		};
		const speed = findChannel(deriveTelemetryChannels({ telemetry }), "speed");
		const values = Array.from(speed?.values ?? []);
		// First sample has no predecessor: NaN gap.
		expect(Number.isNaN(values[0] ?? 0)).toBe(true);
		expect(values[1]).toBeCloseTo(5, 1);
	});

	test("outputs NaN-only values when telemetry is empty", () => {
		const speed = findChannel(
			deriveTelemetryChannels({ telemetry: {} }),
			"speed",
		);
		expect(speed).toBeDefined();
		expect(speed?.values?.length ?? 0).toBe(0);
	});
});

describe("deriveTelemetryChannels — gradient", () => {
	test("computes slope percent over sliding window regression", () => {
		// Uniform motion: horizontal 10 m/s, climb 1 m/s => 10% grade.
		// dLat per meter:
		const m = 1 / 111_195;
		const telemetry: MediaTelemetry = {
			gps: [
				gpsPoint({ t: 0, lat: 0, alt: 0 }),
				gpsPoint({ t: 1, lat: 10 * m, alt: 1 }),
				gpsPoint({ t: 2, lat: 20 * m, alt: 2 }),
				gpsPoint({ t: 3, lat: 30 * m, alt: 3 }),
			],
			gpsSamplingRateHz: 1,
		};
		const gradient = findChannel(
			deriveTelemetryChannels({ telemetry }),
			"gradient",
		);
		expect(gradient?.unit).toBe("%");
		const values = Array.from(gradient?.values ?? []);
		// With a 10 s window over a 4 s track, the window is clamped to the
		// available span, so interior samples must equal 10%.
		expect(values[1]).toBeCloseTo(10, 0);
		expect(values[2]).toBeCloseTo(10, 0);
	});

	test("window with insufficient data yields NaN", () => {
		const telemetry: MediaTelemetry = {
			gps: [gpsPoint({ t: 0, alt: 5 })],
			gpsSamplingRateHz: 1,
		};
		const gradient = findChannel(
			deriveTelemetryChannels({ telemetry }),
			"gradient",
		);
		expect(
			Number.isNaN(Array.from(gradient?.values ?? [Number.NaN])[0] ?? 0),
		).toBe(true);
	});
});

describe("deriveTelemetryChannels — heading", () => {
	test("falls back to GPS bearing when speed > 0.5 m/s and no quaternions", () => {
		const m = 1 / 111_195;
		const telemetry: MediaTelemetry = {
			gps: [
				gpsPoint({ t: 0, lat: 0, lon: 0, speed: 2 }),
				gpsPoint({ t: 1, lat: 0, lon: 10 * m, speed: 2 }),
			],
			gpsSamplingRateHz: 1,
		};
		const heading = findChannel(
			deriveTelemetryChannels({ telemetry }),
			"heading",
		);
		const values = Array.from(heading?.values ?? []);
		// Moving due east => bearing 90 deg.
		expect(values[1]).toBeCloseTo(90, 0);
	});

	test("no quaternions and stationary GPS gives NaN heading", () => {
		const telemetry: MediaTelemetry = {
			gps: [
				gpsPoint({ t: 0, speed: 0 }),
				gpsPoint({ t: 1, lat: 0, lon: 0, speed: 0 }),
			],
			gpsSamplingRateHz: 1,
		};
		const heading = findChannel(
			deriveTelemetryChannels({ telemetry }),
			"heading",
		);
		const values = Array.from(heading?.values ?? []);
		expect(Number.isNaN(values[1] ?? 0)).toBe(true);
	});
	test("uses quaternion yaw with GoPro wire-order correction", () => {
		// Compass (clockwise) 90° = east. Yaw is about physical up (Z);
		// with the wire-order mislabelling stored `y` carries physical Z.
		// Compass = -math yaw (map-view convention), so east is y = -√½.
		const telemetry: MediaTelemetry = {
			quaternions: [
				{ timestamp_us: 0, w: 1, x: 0, y: 0, z: 0 },
				{
					timestamp_us: 1_000_000,
					w: Math.SQRT1_2,
					x: 0,
					y: -Math.SQRT1_2,
					z: 0,
				},
			],
			gpsSamplingRateHz: 1,
		};
		const heading = findChannel(
			deriveTelemetryChannels({ telemetry }),
			"heading",
		);
		expect(heading?.unit).toBe("deg");
		// Quaternion heading runs on its own non-uniform timeline.
		expect(sampleChannel({ channel: heading, timeSec: 0 })).toBeCloseTo(0);
		expect(sampleChannel({ channel: heading, timeSec: 1 })).toBeCloseTo(90, 1);
	});

	test("datetime channel values are epoch milliseconds", () => {
		const telemetry: MediaTelemetry = {
			gps: [gpsPoint({ t: 0 }), gpsPoint({ t: 1 })],
			gpsSamplingRateHz: 1,
		};
		// GPS timestamps in GoPro GPMF are microseconds since video start,
		// not epoch. Without an absolute fix we expect NaN gaps, not throws.
		const datetime = findChannel(
			deriveTelemetryChannels({ telemetry }),
			"datetime",
		);
		expect(datetime).toBeDefined();
		expect(datetime?.values?.length).toBe(2);
	});

	test("temperature channel exists but is all-NaN without BARO data", () => {
		const telemetry: MediaTelemetry = {
			gps: [gpsPoint({ t: 0 })],
			gpsSamplingRateHz: 1,
		};
		const temperature = findChannel(
			deriveTelemetryChannels({ telemetry }),
			"temperature",
		);
		expect(temperature).toBeDefined();
		for (const v of temperature?.values ?? []) {
			expect(Number.isNaN(v)).toBe(true);
		}
	});
});

describe("sampleChannel", () => {
	test("uniform channel samples by index = seconds * rate", () => {
		const channel: GaugeChannel = {
			id: "speed",
			kind: "scalar",
			source: "telemetry",
			labelKey: "x",
			unit: "m/s",
			samplingRateHz: 18,
			values: Float64Array.from({ length: 180 }, (_, i) => i),
		};
		expect(sampleChannel({ channel, timeSec: 0 })).toBeCloseTo(0);
		expect(sampleChannel({ channel, timeSec: 1 })).toBeCloseTo(18);
		expect(sampleChannel({ channel, timeSec: 0.5 })).toBeCloseTo(9);
	});

	test("uniform channel holds boundary values out of range", () => {
		const channel: GaugeChannel = {
			id: "speed",
			kind: "scalar",
			source: "telemetry",
			labelKey: "x",
			unit: "m/s",
			samplingRateHz: 1,
			values: Float64Array.from([10, 20, 30]),
		};
		expect(sampleChannel({ channel, timeSec: -5 })).toBeCloseTo(10);
		expect(sampleChannel({ channel, timeSec: 99 })).toBeCloseTo(30);
	});

	test("non-uniform channel binary-searches and linearly interpolates", () => {
		const channel: GaugeChannel = {
			id: "alt",
			kind: "scalar",
			source: "telemetry",
			labelKey: "x",
			unit: "m",
			times: Float64Array.from([0, 1, 2, 4]),
			values: Float64Array.from([0, 10, 20, 40]),
		};
		expect(sampleChannel({ channel, timeSec: 1.5 })).toBeCloseTo(15);
		expect(sampleChannel({ channel, timeSec: 3 })).toBeCloseTo(30);
		expect(sampleChannel({ channel, timeSec: 0.25 })).toBeCloseTo(2.5);
	});

	test("non-uniform channel holds boundaries out of range", () => {
		const channel: GaugeChannel = {
			id: "alt",
			kind: "scalar",
			source: "telemetry",
			labelKey: "x",
			unit: "m",
			times: Float64Array.from([1, 2]),
			values: Float64Array.from([10, 20]),
		};
		expect(sampleChannel({ channel, timeSec: 0 })).toBeCloseTo(10);
		expect(sampleChannel({ channel, timeSec: 9 })).toBeCloseTo(20);
	});

	test("channel without arrays returns NaN", () => {
		const channel: GaugeChannel = {
			id: "speed",
			kind: "scalar",
			source: "telemetry",
			labelKey: "x",
			unit: "m/s",
		};
		expect(Number.isNaN(sampleChannel({ channel, timeSec: 1 }))).toBe(true);
	});
});

describe("quatToYawDeg", () => {
	test("identity quaternion is 0 deg", () => {
		expect(quatToYawDeg({ w: 1, x: 0, y: 0, z: 0 })).toBeCloseTo(0);
	});

	test("east (90° compass) is stored y = -√½", () => {
		// Compass = -math yaw; stored `y` carries physical Z (up).
		const yaw = quatToYawDeg({
			w: Math.SQRT1_2,
			x: 0,
			y: -Math.SQRT1_2,
			z: 0,
		});
		expect(yaw).toBeCloseTo(90, 1);
	});
});

describe("deriveTelemetryChannels — GNSS timing & state handling", () => {
	test("delayedGPS5s — source-video blanks prestart data (NaN/fix lost) and preserves 5s offset", () => {
		const telemetry: MediaTelemetry = {
			gpsTimeBase: "source-video",
			gps: [
				gpsPoint({
					t: 5,
					lat: 22.5,
					lon: 113.9,
					alt: 100,
					speed: 4.7,
					isAcquired: true,
				}),
				gpsPoint({
					t: 6,
					lat: 22.501,
					lon: 113.901,
					alt: 102,
					speed: 4.8,
					isAcquired: true,
				}),
				gpsPoint({
					t: 7,
					lat: 22.502,
					lon: 113.902,
					alt: 104,
					speed: 5.0,
					isAcquired: true,
				}),
			],
			gpsSamplingRateHz: 1,
		};
		const channels = deriveTelemetryChannels({ telemetry });
		const speed = findChannel(channels, "speed");
		const fix = findChannel(channels, "gps-fix");
		const alt = findChannel(channels, "altitude");

		// First point preserves 5.0 s offset (no subtraction to 0)
		expect(speed.times?.[0]).toBeCloseTo(5.0);

		// Before 5s: scalar channels must be blank (NaN) and fix must NOT be locked (0)
		expect(Number.isNaN(sampleChannel({ channel: speed, timeSec: 2.0 }))).toBe(
			true,
		);
		expect(Number.isNaN(sampleChannel({ channel: alt, timeSec: 2.0 }))).toBe(
			true,
		);
		expect(sampleChannel({ channel: fix, timeSec: 2.0 })).toBe(0); // fix not locked

		// At or after 5s: valid acquired data
		expect(sampleChannel({ channel: speed, timeSec: 5.0 })).toBeCloseTo(4.7);
		expect(sampleChannel({ channel: fix, timeSec: 5.0 })).toBe(1);
		expect(sampleChannel({ channel: speed, timeSec: 6.5 })).toBeCloseTo(4.9);
	});

	test("repeatedheld states — preserves held frame states and sampling across entire sequence", () => {
		// Simulate 1 Hz GPS held across 4 frames at 4 fps
		const telemetry: MediaTelemetry = {
			gpsTimeBase: "source-video",
			gps: [
				gpsPoint({ t: 0.0, lat: 22.5, lon: 113.9, speed: 3.0 }),
				gpsPoint({ t: 0.25, lat: 22.5, lon: 113.9, speed: 3.0 }),
				gpsPoint({ t: 0.5, lat: 22.5, lon: 113.9, speed: 3.0 }),
				gpsPoint({ t: 0.75, lat: 22.5, lon: 113.9, speed: 3.0 }),
				gpsPoint({ t: 1.0, lat: 22.51, lon: 113.91, speed: 6.0 }),
			],
			gpsSamplingRateHz: 1,
		};
		const channels = deriveTelemetryChannels({ telemetry });
		const speed = findChannel(channels, "speed");
		expect(speed?.times?.length).toBe(5);
		// Frame at 0.5 s retrieves held speed 3.0 m/s
		expect(sampleChannel({ channel: speed, timeSec: 0.5 })).toBeCloseTo(3.0);
		expect(sampleChannel({ channel: speed, timeSec: 1.0 })).toBeCloseTo(6.0);
	});

	test("lossfix — unacquired rows flag gps-fix lost and avoid fake numbers or interpolation", () => {
		const telemetry: MediaTelemetry = {
			gps: [
				gpsPoint({
					t: 0,
					lat: 22.5,
					lon: 113.9,
					alt: 100,
					speed: 5.0,
					isAcquired: true,
				}),
				gpsPoint({ t: 1, lat: 0, lon: 0, alt: 0, speed: 0, isAcquired: false }), // lost fix
				gpsPoint({
					t: 2,
					lat: 22.501,
					lon: 113.901,
					alt: 120,
					speed: 6.0,
					isAcquired: true,
				}),
			],
			gpsSamplingRateHz: 1,
		};
		const channels = deriveTelemetryChannels({ telemetry });
		const fix = findChannel(channels, "gps-fix");
		expect(fix.values?.[0]).toBe(1); // acquired
		expect(fix.values?.[1]).toBe(0); // lost
		expect(fix.values?.[2]).toBe(1); // acquired

		const alt = findChannel(channels, "altitude");
		expect(alt.values?.[0]).toBe(100);
		expect(Number.isNaN(alt.values?.[1] ?? 0)).toBe(true);
		expect(alt.values?.[2]).toBe(120);

		// Lost fix gap must NOT interpolate fake intermediate altitudes or speeds
		expect(Number.isNaN(sampleChannel({ channel: alt, timeSec: 0.5 }))).toBe(
			true,
		);
		expect(Number.isNaN(sampleChannel({ channel: alt, timeSec: 1.0 }))).toBe(
			true,
		);
		expect(Number.isNaN(sampleChannel({ channel: alt, timeSec: 1.5 }))).toBe(
			true,
		);
		expect(sampleChannel({ channel: alt, timeSec: 0.0 })).toBeCloseTo(100);
		expect(sampleChannel({ channel: alt, timeSec: 2.0 })).toBeCloseTo(120);
	});

	test("out-of-order & duplicate times — stable sort keeps every finite row and duplicate timestamps", () => {
		const telemetry: MediaTelemetry = {
			gpsTimeBase: "source-video",
			gps: [
				{
					timestamp_us: 0,
					lat: 22.5,
					lon: 113.9,
					alt: 10,
					speed: 2.0,
					isAcquired: true,
				},
				{
					timestamp_us: Number.NaN,
					lat: 22.5,
					lon: 113.9,
					alt: 10,
					speed: 2.0,
					isAcquired: true,
				}, // corrupt
				{
					timestamp_us: 1_000_000,
					lat: 22.5,
					lon: 113.9,
					alt: 12,
					speed: 3.0,
					isAcquired: true,
				},
				{
					timestamp_us: 500_000,
					lat: 22.5,
					lon: 113.9,
					alt: 11,
					speed: 2.5,
					isAcquired: true,
				}, // out of order, still valid
				{
					timestamp_us: 1_000_000,
					lat: 22.5,
					lon: 113.9,
					alt: 12,
					speed: 3.0,
					isAcquired: true,
				}, // duplicate time
				{
					timestamp_us: 2_000_000,
					lat: 22.51,
					lon: 113.91,
					alt: 14,
					speed: 4.0,
					isAcquired: true,
				},
			],
			gpsSamplingRateHz: 1,
		};
		const channels = deriveTelemetryChannels({ telemetry });
		const alt = findChannel(channels, "altitude");
		// 6 rows minus the NaN timestamp = 5 rows, restored to chronological
		// order; the duplicate 1.0 s row stays (stable sort, parse order).
		expect(alt.times?.length).toBe(5);
		expect(Array.from(alt.times ?? [])).toEqual([0, 0.5, 1, 1, 2]);
		expect(Array.from(alt.values ?? [])).toEqual([10, 11, 12, 12, 14]);

		// Duplicate timestamp does not produce zero-division or crash, and
		// the interpolated segment now sits between 0.5 s and 1.0 s.
		expect(sampleChannel({ channel: alt, timeSec: 0.75 })).toBeCloseTo(11.5);
		expect(sampleChannel({ channel: alt, timeSec: 1.0 })).toBeCloseTo(12);
		expect(sampleChannel({ channel: alt, timeSec: 1.5 })).toBeCloseTo(13);
	});

	test("fragmented chunk order — chronological sort resurrects samples after a forward jump", () => {
		// GPMF multi-chunk files interleave GPS chunks as 1s,2s,5s,3s,4s.
		// Timestamps must be sorted, not filtered against a running maximum,
		// or the 3 s / 4 s rows disappear from every derived channel.
		const rows = [
			{ t: 1, alt: 10 },
			{ t: 2, alt: 20 },
			{ t: 5, alt: 50 },
			{ t: 3, alt: 30 },
			{ t: 4, alt: 40 },
		];
		const telemetry: MediaTelemetry = {
			gpsTimeBase: "source-video",
			gps: rows.map((row) => ({
				timestamp_us: row.t * 1_000_000,
				lat: 22.5,
				lon: 113.9 + row.t * 0.0001,
				alt: row.alt,
				speed: 3,
				isAcquired: true,
			})),
			gpsSamplingRateHz: 1,
		};
		const alt = findChannel(deriveTelemetryChannels({ telemetry }), "altitude");
		expect(Array.from(alt.times ?? [])).toEqual([1, 2, 3, 4, 5]);
		expect(Array.from(alt.values ?? [])).toEqual([10, 20, 30, 40, 50]);
		expect(sampleChannel({ channel: alt, timeSec: 3.5 })).toBeCloseTo(35);
		expect(sampleChannel({ channel: alt, timeSec: 5 })).toBeCloseTo(50);
	});

	test("0speed — valid stationary 0 speed preserved without NaN or drift jitter", () => {
		const telemetry: MediaTelemetry = {
			gps: [
				gpsPoint({ t: 0, speed: 0.0 }),
				gpsPoint({ t: 1, speed: 0.0 }),
				gpsPoint({ t: 2, speed: 0.0 }),
			],
			gpsSamplingRateHz: 1,
		};
		const channels = deriveTelemetryChannels({ telemetry });
		const speed = findChannel(channels, "speed");
		expect(speed?.values?.[0]).toBe(0.0);
		expect(speed?.values?.[1]).toBe(0.0);
		expect(speed?.values?.[2]).toBe(0.0);

		// Heading must not spin wildly on stationary GPS (<= 0.5 m/s threshold)
		const heading = findChannel(channels, "heading");
		expect(Number.isNaN(heading?.values?.[1] ?? 0)).toBe(true);
	});

	test("epoch compatibility — unmarked GPS retains epoch firstpoint origin subtraction", () => {
		const epochBase = 1_700_000_000 * 1_000_000; // Unix microseconds
		const telemetry: MediaTelemetry = {
			gps: [
				{
					timestamp_us: epochBase,
					lat: 45.0,
					lon: -75.0,
					alt: 100,
					isAcquired: true,
				},
				{
					timestamp_us: epochBase + 1_000_000,
					lat: 45.01,
					lon: -75.01,
					alt: 101,
					isAcquired: true,
				},
				{
					timestamp_us: epochBase + 2_500_000,
					lat: 45.02,
					lon: -75.02,
					alt: 102,
					isAcquired: true,
				},
			],
			gpsSamplingRateHz: 1,
		};
		const channels = deriveTelemetryChannels({ telemetry });
		const alt = findChannel(channels, "altitude");
		expect(alt?.times).toBeDefined();
		expect(alt?.times?.[0]).toBeCloseTo(0.0);
		expect(alt?.times?.[1]).toBeCloseTo(1.0);
		expect(alt?.times?.[2]).toBeCloseTo(2.5);
		expect(sampleChannel({ channel: alt, timeSec: 0.0 })).toBeCloseTo(100);
		expect(sampleChannel({ channel: alt, timeSec: 1.0 })).toBeCloseTo(101);
	});

	test("nonuniform timing — accurately binary-searches and interpolates non-uniform timestamps", () => {
		const telemetry: MediaTelemetry = {
			gpsTimeBase: "source-video",
			gps: [
				gpsPoint({ t: 0.0, speed: 10.0 }),
				gpsPoint({ t: 0.25, speed: 20.0 }),
				gpsPoint({ t: 1.25, speed: 30.0 }),
				gpsPoint({ t: 3.0, speed: 40.0 }),
			],
			gpsSamplingRateHz: 1,
		};
		const channels = deriveTelemetryChannels({ telemetry });
		const speed = findChannel(channels, "speed");
		// t = 0.125 is halfway between 0.0 (10) and 0.25 (20) => 15.0
		expect(sampleChannel({ channel: speed, timeSec: 0.125 })).toBeCloseTo(15.0);
		// t = 0.75 is halfway between 0.25 (20) and 1.25 (30) => 25.0
		expect(sampleChannel({ channel: speed, timeSec: 0.75 })).toBeCloseTo(25.0);
	});

	test("gpsTimeBase — JSON serde matches Rust camelCase field name and enum values", () => {
		const rawJson = JSON.stringify({
			cameraBrand: "GoPro",
			gpsTimeBase: "source-video",
			gps: [
				{
					timestamp_us: 5_000_000,
					lat: 22.5,
					lon: 113.9,
					alt: 0,
					isAcquired: true,
				},
			],
		});
		expect(rawJson).toContain('"gpsTimeBase":"source-video"');

		const deserialized: MediaTelemetry = JSON.parse(rawJson);
		expect(deserialized.gpsTimeBase).toBe("source-video");

		const channels = deriveTelemetryChannels({ telemetry: deserialized });
		const speed = findChannel(channels, "speed");
		expect(speed.timeBase).toBe("source-video");

		// Round-trip with 'unix'
		const unixJson = JSON.stringify({ gpsTimeBase: "unix" });
		const unixTelemetry: MediaTelemetry = JSON.parse(unixJson);
		expect(unixTelemetry.gpsTimeBase).toBe("unix");

		// Without field (None in Rust)
		const emptyJson = JSON.stringify({});
		const emptyTelemetry: MediaTelemetry = JSON.parse(emptyJson);
		expect(emptyTelemetry.gpsTimeBase).toBeUndefined();
	});
});
