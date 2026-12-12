import { beforeAll, describe, expect, it } from "bun:test";
import {
	getGpsMetadata,
	initializeNativeMediaPolicy,
} from "@rimecut/media-telemetry";
import type { MediaTelemetry } from "@rimecut/media-telemetry";

beforeAll(async () => {
	await initializeNativeMediaPolicy();
});

describe("Rust GPS metadata policy", () => {
	it("uses Rust bbox, duration, and rate policy for valid tracks", async () => {
		const telemetry: MediaTelemetry = {
			gps: [
				{ timestamp_us: 0, lat: 45, lon: -75, alt: 0 },
				{ timestamp_us: 1_000_000, lat: 45.1, lon: -74.8, alt: 0 },
				{ timestamp_us: 2_000_000, lat: 44.9, lon: -75.2, alt: 0 },
			],
		};
		const metadata = getGpsMetadata({ telemetry, mediaId: "media" });
		expect(metadata).toEqual({
			hasGps: true,
			hasQuaternions: false,
			sampleCount: 3,
			sampleRate: 1,
			bbox: { minLat: 44.9, maxLat: 45.1, minLon: -75.2, maxLon: -74.8 },
			durationSec: 2,
			gpsDataRef: "media",
		});
	});

	it("carries the telemetry GPS time base into map metadata", async () => {
		const telemetry: MediaTelemetry = {
			gpsTimeBase: "source-video",
			gps: [
				{ timestamp_us: 5_000_000, lat: 22.5, lon: 113.9, alt: 0 },
				{ timestamp_us: 6_000_000, lat: 22.501, lon: 113.901, alt: 0 },
			],
		};
		const metadata = getGpsMetadata({ telemetry, mediaId: "delayed" });
		expect(metadata?.gpsTimeBase).toBe("source-video");

		const unmarked = getGpsMetadata({
			telemetry: {
				gps: [{ timestamp_us: 0, lat: 1, lon: 2, alt: 0 }],
			},
			mediaId: "legacy",
		});
		expect(unmarked?.gpsTimeBase).toBeUndefined();
	});

	it("uses persisted GPS sample rate for old telemetry blobs", async () => {
		const telemetry: MediaTelemetry = {
			gps: [
				{ timestamp_us: 0, lat: 0, lon: 0, alt: 0 },
				{ timestamp_us: 1_000_000, lat: 1, lon: 1, alt: 0 },
			],
			gpsSamplingRateHz: 18,
		};
		const metadata = getGpsMetadata({ telemetry, mediaId: "old" });
		expect(metadata?.sampleRate).toBe(18);
	});

	it("keeps degenerate or reversed timestamps at zero duration and rate", async () => {
		const telemetry: MediaTelemetry = {
			gps: [
				{ timestamp_us: 1_000_000, lat: 0, lon: 0, alt: 0 },
				{ timestamp_us: 0, lat: 1, lon: 1, alt: 0 },
			],
		};
		const metadata = getGpsMetadata({ telemetry, mediaId: "bad-time" });
		expect(metadata?.durationSec).toBe(0);
		expect(metadata?.sampleRate).toBe(0);
	});
});
