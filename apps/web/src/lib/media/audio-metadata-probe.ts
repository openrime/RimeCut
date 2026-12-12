/**
 * Audio-track metadata probing shared by the media import path and the
 * audio playback path.
 *
 * `ensureAssetAudioMetadata` reads the primary audio track's channel count
 * and sample rate once per asset (mediabunny header-level read, no PCM
 * decode) and caches the promise, so callers can fire it from every entry
 * point — import, project load, playback reconcile — without duplicate
 * probes. Populating `asset.audio.channels` at import time is what lets
 * plugin facets (e.g. panorama's spatial-audio gate) make per-track
 * decisions before the user ever presses play.
 */

import { ALL_FORMATS, Input } from "mediabunny";

import type { MediaAsset } from "./types";
// MUST use the `@/` specifier: the Tauri build aliases exactly this form
// to the native adapter that can read path-backed sources. A relative
// import would silently resolve to the web-only adapter in Tauri and
// every native-path probe would fail.
import { mediaInputSourceAdapter } from "@/lib/media/input-source";

export interface AudioTrackMetadata {
	channels: number;
	sampleRate: number;
}

/**
 * Read the primary audio track's `numberOfChannels` and `sampleRate` via
 * mediabunny. Returns `null` when the file has no audio track.
 */
async function probeAudioMetadata(
	source: MediaAsset["source"],
): Promise<AudioTrackMetadata | null> {
	const input = new Input({
		source: mediaInputSourceAdapter.create(source),
		formats: ALL_FORMATS,
	});
	try {
		const track = await input.getPrimaryAudioTrack();
		if (!track) return null;
		return {
			channels: track.numberOfChannels,
			sampleRate: track.sampleRate,
		};
	} finally {
		input.dispose();
	}
}
/** True when the asset carries no `audio.channels`/`audio.sampleRate` yet. */
export function mediaAssetLacksAudioMeta(asset: unknown): boolean {
	if (typeof asset !== "object" || asset === null || !("audio" in asset)) {
		return true;
	}
	const audio: unknown = asset.audio;
	if (
		typeof audio !== "object" ||
		audio === null ||
		!("channels" in audio) ||
		!("sampleRate" in audio)
	) {
		return true;
	}
	return (
		typeof audio.channels !== "number" || typeof audio.sampleRate !== "number"
	);
}

/**
 * Probe (once per asset id) and resolve the audio track metadata.
 *
 * Result semantics — callers MUST distinguish them:
 * - resolves `{channels, sampleRate}`  — probed successfully.
 * - resolves `null`                    — container parsed, no audio track.
 *   Cached for the whole session (no retry storm).
 * - rejects                            — probe could not run (unreadable
 *   source, native path not yet allow-listed, parse error). The cache
 *   entry is dropped so a later kick (resource commit, playback
 *   reconcile, project reload) can retry; a rejection must never be
 *   reported as "no audio track".
 *
 * `probeImpl` exists for tests; production callers omit it.
 */
export function ensureAssetAudioMetadata(
	asset: MediaAsset,
	probeImpl: (
		source: MediaAsset["source"],
	) => Promise<AudioTrackMetadata | null> = probeAudioMetadata,
): Promise<AudioTrackMetadata | null> {
	const key = asset.id;
	const existing = inflightProbes.get(key);
	if (existing) return existing;
	const promise = probeImpl(asset.source);
	inflightProbes.set(key, promise);
	// Drop the cache entry when the probe could not run, so a later kick
	// retries instead of being stuck on a cached failure. Successes —
	// including a confirmed `null` (no audio track) — stay cached.
	promise.catch(() => {
		if (inflightProbes.get(key) === promise) inflightProbes.delete(key);
	});
	return promise;
}

const inflightProbes = new Map<string, Promise<AudioTrackMetadata | null>>();
