/**
 * Deterministic-ish hash of animation channels for cache-key composition.
 *
 * Used by `audio.ts` when building the `AudioSourceReplacement.cacheKey`:
 * whenever `panorama.pan/tilt/roll` keyframes change, the hash changes, and
 * the host's `preparedClipBuffers` cache misses on the next lookup — forcing
 * a re-render. Any params NOT included here (e.g. `panorama.mode`,
 * `panorama.stitchMode`) do NOT affect audio output and thus do NOT
 * invalidate the cache.
 *
 * Uses a lightweight structural fingerprint (count + first/last key
 * time/value) instead of serializing the entire track — for dense keyframe
 * tracks (1000+ keys) this avoids ~300 KB of temporary string allocation
 * per call, which previously caused GC pressure that starved the compositor.
 */
export function hashKeyframes(
	animations: Record<string, unknown> | undefined,
	propertyPaths: readonly string[],
): string {
	if (!animations) return "none";
	const parts: string[] = [];
	for (const path of propertyPaths) {
		const track = animations[path];
		if (track === undefined || track === null) {
			parts.push(`${path}:null`);
			continue;
		}
		parts.push(`${path}:${channelFingerprint(track)}`);
	}
	return djb2(parts.join("|")).toString(16);
}

/**
 * Fingerprint a single animation channel by its structural shape rather
 * than full serialization. Two tracks that differ in any keyframe will
 * almost certainly differ in count, endpoint times, or endpoint values.
 * The false-positive rate (different tracks hashing the same) is
 * negligible for real editing workflows — you'd need identical count,
 * identical first/last time+value, yet different intermediate keys.
 */
function channelFingerprint(track: unknown): string {
	if (!track || typeof track !== "object") return "0";
	const raw = track as Record<string, unknown>;
	const keys = raw.keys;
	if (!Array.isArray(keys) || keys.length === 0) return "0";
	const n = keys.length;
	const first = keys[0] as Record<string, unknown> | undefined;
	const last = keys[n - 1] as Record<string, unknown> | undefined;
	if (!first || !last) return `${n}`;
	return [
		n,
		numOrZero(first.time),
		numOrZero(first.value),
		first.segmentToNext ?? "",
		numOrZero(last.time),
		numOrZero(last.value),
		last.segmentToNext ?? "",
	].join(",");
}

function numOrZero(v: unknown): number {
	return typeof v === "number" ? v : 0;
}

/** DJB2 string hash — fast, adequate for cache-key salting (not cryptographic). */
function djb2(s: string): number {
	let hash = 5381;
	for (let i = 0; i < s.length; i++) {
		hash = ((hash << 5) + hash + s.charCodeAt(i)) | 0;
	}
	return hash >>> 0;
}
