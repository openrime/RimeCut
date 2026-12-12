import { describe, expect, test } from "bun:test";
import { loadGaugeChannels } from "../data-service";
import { sampleChannel, type GaugeChannel } from "@rimecut/media-telemetry";
import type { TelemetryChannelProvider } from "../capability";

function telemetryLookup(result: {
	meta?: unknown;
	gps?: unknown[];
	quaternions?: unknown[];
}) {
	return async (store: string, _assetId: string) => {
		if (store === "meta") return result.meta ?? null;
		if (store === "gps") return result.gps ?? [];
		if (store === "quaternions") return result.quaternions ?? [];
		return null;
	};
}

describe("loadGaugeChannels (A source)", () => {
	test("preserves source-video GPS offset loaded from stored metadata", async () => {
		const channels = await loadGaugeChannels({
			assetId: "delayed-gps-source-video",
			lookupStores: telemetryLookup({
				meta: { gpsSamplingRateHz: 1, gpsTimeBase: "source-video" },
				gps: [
					{
						timestamp_us: 5_000_000,
						lat: 22,
						lon: 113,
						alt: -3,
						speed: 0,
						isAcquired: true,
					},
					{
						timestamp_us: 7_000_000,
						lat: 22.001,
						lon: 113,
						alt: 1,
						speed: 2,
						isAcquired: true,
					},
				],
			}),
		});
		const speed = channels.find((channel) => channel.id === "speed");
		if (!speed) throw new Error("Missing speed channel");
		expect(Number.isNaN(sampleChannel({ channel: speed, timeSec: 0 }))).toBe(
			true,
		);
		expect(sampleChannel({ channel: speed, timeSec: 5 })).toBe(0);
		expect(sampleChannel({ channel: speed, timeSec: 7 })).toBe(2);
	});
	test("derives baseline channels from stored telemetry", async () => {
		const channels = await loadGaugeChannels({
			assetId: "a1",
			lookupStores: telemetryLookup({
				meta: { gpsSamplingRateHz: 1 },
				gps: [
					{
						timestamp_us: 0,
						lat: 0,
						lon: 0,
						alt: 0,
						speed: 3,
						isAcquired: true,
					},
					{
						timestamp_us: 1_000_000,
						lat: 0.00009,
						lon: 0,
						alt: 1,
						speed: 4,
						isAcquired: true,
					},
				],
			}),
		});
		const ids = channels.map((c) => c.id);
		expect(ids).toContain("speed");
		expect(ids).toContain("gps-fix");
		expect(ids).toContain("heading");
	});

	test("missing telemetry yields an empty A-channel set, never a throw", async () => {
		const channels = await loadGaugeChannels({
			assetId: "missing",
			lookupStores: telemetryLookup({}),
		});
		expect(channels).toEqual([]);
	});

	test("provider channels merge over baseline on id collision", async () => {
		const providerChannel: GaugeChannel = {
			id: "speed",
			kind: "scalar",
			source: "telemetry",
			labelKey: "premium.speed",
			unit: "m/s",
			samplingRateHz: 1,
			values: Float64Array.from([99]),
		};
		const provider: TelemetryChannelProvider = {
			getChannels: async () => [providerChannel],
		};
		const channels = await loadGaugeChannels({
			assetId: "merge",
			lookupStores: telemetryLookup({
				meta: { gpsSamplingRateHz: 1 },
				gps: [{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 3 }],
			}),
			provider,
		});
		const speed = channels.find((c) => c.id === "speed");
		expect(speed?.labelKey).toBe("premium.speed");
	});

	test("a throwing provider degrades to baseline with a warning", async () => {
		const warn = console.warn;
		const warnings: unknown[] = [];
		console.warn = (...args: unknown[]) => warnings.push(args);
		try {
			const channels = await loadGaugeChannels({
				assetId: "throwing",
				lookupStores: telemetryLookup({
					meta: { gpsSamplingRateHz: 1 },
					gps: [{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 3 }],
				}),
				provider: {
					getChannels: async () => {
						throw new Error("premium exploded");
					},
				},
			});
			const speed = channels.find((c) => c.id === "speed");
			expect(speed?.labelKey).toBe("gauge.channel.speed");
			expect(warnings.length).toBeGreaterThan(0);
		} finally {
			console.warn = warn;
		}
	});

	test("snapshots are cached per asset and immutable", async () => {
		let calls = 0;
		const stores = async (store: string, _assetId: string) => {
			calls++;
			if (store === "meta") return { gpsSamplingRateHz: 1 };
			if (store === "gps")
				return [{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 3 }];
			return [];
		};
		const first = await loadGaugeChannels({
			assetId: "cached",
			lookupStores: stores,
		});
		const second = await loadGaugeChannels({
			assetId: "cached",
			lookupStores: stores,
		});
		expect(second).toBe(first);
		expect(calls).toBeLessThan(6);
	});
});
