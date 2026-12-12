import { describe, expect, test } from "bun:test";

import {
	ensureAssetAudioMetadata,
	mediaAssetLacksAudioMeta,
	type AudioTrackMetadata,
} from "../audio-metadata-probe";
import type { MediaAsset } from "../types";

function fakeAsset(id: string): MediaAsset {
	return {
		id,
		name: `asset-${id}`,
		type: "video",
		source: { kind: "file", file: new File([], id) },
	} as unknown as MediaAsset;
}

describe("mediaAssetLacksAudioMeta", () => {
	test("missing / partial audio metadata counts as lacking", () => {
		expect(mediaAssetLacksAudioMeta(null)).toBe(true);
		expect(mediaAssetLacksAudioMeta({})).toBe(true);
		expect(mediaAssetLacksAudioMeta({ audio: null })).toBe(true);
		expect(mediaAssetLacksAudioMeta({ audio: { channels: 4 } })).toBe(true);
		expect(
			mediaAssetLacksAudioMeta({
				audio: { channels: "4", sampleRate: 48000 },
			}),
		).toBe(true);
	});

	test("complete metadata counts as probed", () => {
		expect(
			mediaAssetLacksAudioMeta({
				audio: { channels: 4, sampleRate: 48000 },
			}),
		).toBe(false);
		expect(
			mediaAssetLacksAudioMeta({
				audio: { channels: 2, sampleRate: 44100 },
			}),
		).toBe(false);
	});
});

describe("ensureAssetAudioMetadata", () => {
	test("concurrent calls share one probe; completed results stay cached", async () => {
		const asset = fakeAsset("unit-cache-dedupe");
		let probes = 0;
		const first = Promise.withResolvers<AudioTrackMetadata>();
		const probeImpl = () => {
			probes += 1;
			return first.promise;
		};

		// Second call lands while the first probe is still in flight.
		const pendingA = ensureAssetAudioMetadata(asset, probeImpl);
		const pendingB = ensureAssetAudioMetadata(asset, probeImpl);
		first.resolve({ channels: 4, sampleRate: 48000 });
		const [a, b] = await Promise.all([pendingA, pendingB]);
		expect(a).toEqual({ channels: 4, sampleRate: 48000 });
		expect(b).toEqual(a);

		// Sequential call after completion must reuse the cached result,
		// not re-probe — the "no retry storm" contract.
		const again = await ensureAssetAudioMetadata(asset, probeImpl);
		expect(again).toEqual(a);
		expect(probes).toBe(1);
	});

	test("no-audio-track null resolves (never rejects) and stays cached", async () => {
		const asset = fakeAsset("unit-no-audio");
		let probes = 0;
		const probeImpl = async (): Promise<AudioTrackMetadata | null> => {
			probes += 1;
			return null;
		};
		expect(await ensureAssetAudioMetadata(asset, probeImpl)).toBeNull();
		expect(await ensureAssetAudioMetadata(asset, probeImpl)).toBeNull();
		expect(probes).toBe(1);
	});

	test("probe errors reject, drop the cache entry, and allow retry", async () => {
		const asset = fakeAsset("unit-probe-error");
		let attempts = 0;
		const probeImpl = async (): Promise<AudioTrackMetadata | null> => {
			attempts += 1;
			if (attempts === 1) throw new Error("boom");
			return { channels: 4, sampleRate: 48000 };
		};
		await expect(ensureAssetAudioMetadata(asset, probeImpl)).rejects.toThrow(
			"boom",
		);
		// The failed entry is dropped, so the retry probes again and
		// succeeds — a transient failure must not be cached as final.
		await expect(ensureAssetAudioMetadata(asset, probeImpl)).resolves.toEqual({
			channels: 4,
			sampleRate: 48000,
		});
		expect(attempts).toBe(2);
	});

	test("distinct asset ids probe independently", async () => {
		const seen: string[] = [];
		const probeImpl = async (
			source: MediaAsset["source"],
		): Promise<AudioTrackMetadata | null> => {
			seen.push((source as { file: File }).file.name);
			return { channels: 2, sampleRate: 48000 };
		};
		await Promise.all([
			ensureAssetAudioMetadata(fakeAsset("unit-distinct-a"), probeImpl),
			ensureAssetAudioMetadata(fakeAsset("unit-distinct-b"), probeImpl),
		]);
		expect(seen.sort()).toEqual(["unit-distinct-a", "unit-distinct-b"]);
	});
});
