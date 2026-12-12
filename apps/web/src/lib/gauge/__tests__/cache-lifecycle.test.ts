import { describe, expect, test } from "bun:test";
import {
	invalidateGaugeChannels,
	loadGaugeChannels,
	peekGaugeChannels,
} from "@/lib/gauge/data-service";
import type { GaugeChannel } from "@rimecut/media-telemetry";

function _speedSnapshot(): GaugeChannel[] {
	return [
		{
			id: "speed",
			kind: "scalar",
			source: "telemetry",
			labelKey: "gauge.channel.speed",
			unit: "m/s",
			samplingRateHz: 1,
			values: Float64Array.from([7, 9, 11]),
		},
	];
}

describe("gauge channel snapshot cache lifecycle", () => {
	test("non-empty snapshots survive node rebuilds (module-level cache)", async () => {
		const loaded = await loadGaugeChannels({
			assetId: "lifecycle-real",
			lookupStores: async () => null,
		}).then(
			() => undefined,
			() => undefined,
		);
		void loaded;
		// Seed a non-empty snapshot through the same loader the node uses.
		const seeded = await loadGaugeChannels({
			assetId: "lifecycle-seeded",
			lookupStores: async (store) => {
				if (store === "meta") return { gpsSamplingRateHz: 1 };
				if (store === "gps")
					return [{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 7 }];
				return [];
			},
		});
		const peeked = peekGaugeChannels({ assetId: "lifecycle-seeded" });
		expect(peeked).toBe(seeded);
	});

	test("empty snapshots are negative-cached briefly, not re-read per frame", async () => {
		await loadGaugeChannels({
			assetId: "lifecycle-empty",
			lookupStores: async () => null,
		});
		// Inside the TTL window the peek answers [] synchronously — the
		// render path must not kick another IndexedDB load per frame.
		expect(peekGaugeChannels({ assetId: "lifecycle-empty" })).toEqual([]);
	});

	test("invalidation drops positive and negative snapshots immediately", async () => {
		const assetId = "lifecycle-replacement";
		const lookupStores = async (store: string) =>
			store === "gps"
				? [{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 7 }]
				: null;
		await loadGaugeChannels({ assetId, lookupStores });
		invalidateGaugeChannels(assetId);
		expect(peekGaugeChannels({ assetId })).toBeNull();
		expect(
			await loadGaugeChannels({ assetId, lookupStores: async () => null }),
		).toEqual([]);
		invalidateGaugeChannels(assetId);
		expect(
			(await loadGaugeChannels({ assetId, lookupStores })).length,
		).toBeGreaterThan(0);
	});

	test("an invalidated in-flight read cannot return or cache the previous recording", async () => {
		const assetId = "lifecycle-inflight";
		const oldGps = Promise.withResolvers<unknown>();
		const old = loadGaugeChannels({
			assetId,
			lookupStores: async (store) => (store === "gps" ? oldGps.promise : null),
		});
		invalidateGaugeChannels(assetId);
		const replacement = await loadGaugeChannels({
			assetId,
			lookupStores: async (store) =>
				store === "gps"
					? [{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 99 }]
					: null,
		});
		oldGps.resolve([{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 7 }]);
		expect(await old).toEqual([]);
		expect(peekGaugeChannels({ assetId })).toBe(replacement);
	});
});
