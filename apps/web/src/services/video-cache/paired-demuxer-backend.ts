import { createPromiseResolvers } from "@/utils/promise";
/**
 * PairedDemuxerBackend — the F0.4 dual-track demuxer for the PairedProducer
 * path.
 *
 * PAIRED_INVARIANT (§0.1, §0.3): both tracks share a single `metas` array
 * because hardware sync guarantees `track0.metas[i] === track1.metas[i]`
 * for all frame index, timestamp, and keyframe fields. `create()` verifies
 * this precondition via `verifyPairedInvariant` and returns `"degraded"`
 * when the check fails; init-pipeline promotes that to a thrown error
 * because there is no legacy fallback.
 */

import { EncodedPacketSink, type InputVideoTrack } from "mediabunny";
import { type FrameMeta, verifyPairedInvariant } from "@rimecut/api/shared";
import { presentationIndexForTimestamp } from "./presentation-index";

/**
 * Drain metadata-only packets to build a presentation-ordered frame index.
 * Metadata-only means no sample bytes leave mediabunny; this is cheap even at
 * 8K duration (typically 100-300ms per track). Used by `create()` to verify
 * the paired invariant and to seed the shared metas array.
 */
async function drainMetas(sink: EncodedPacketSink): Promise<FrameMeta[]> {
	const metas: FrameMeta[] = [];
	for await (const packet of sink.packets(undefined, undefined, {
		metadataOnly: true,
	})) {
		metas.push({
			tsUs: packet.microsecondTimestamp,
			isKey: packet.type === "key",
		});
	}
	// Sort into presentation order (decode order may differ for B-frames).
	metas.sort((a, b) => a.tsUs - b.tsUs);
	return metas;
}

/**
 * Stream `EncodedVideoChunk`s from an `EncodedPacketSink`, starting at the
 * keyframe at/before `fromSecs` (or from the very start when null).
 *
 * Includes a 10× retry with 50ms backoff because mediabunny's packet source
 * may not be ready immediately after pipeline init (BlobSource/IndexedDB
 * warmup). Empty first attempts are logged for diagnostics.
 */
async function* streamFromSink(
	sink: EncodedPacketSink,
	fromSecs: number | null,
): AsyncGenerator<EncodedVideoChunk, void, unknown> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const startPacket =
			fromSecs === null
				? null
				: // verifyKeyPackets: mediabunny's index can report delta
					// packets as "key" (e.g. open-GOP streams). Starting a
					// decode session on such a packet wedges the decoder:
					// chunks are accepted, no frames are ever produced, no
					// error fires. Verification is cheap and only runs once
					// per stream start.
					await sink.getKeyPacket(fromSecs, { verifyKeyPackets: true });
		let yielded = false;
		for await (const packet of sink.packets(startPacket ?? undefined)) {
			yielded = true;
			yield packet.toEncodedVideoChunk();
		}
		if (yielded) return;
		console.warn(
			"[demux] streamFrom empty, retry",
			attempt,
			"fromSecs=",
			fromSecs,
		);
		const { promise, resolve } = createPromiseResolvers<void>();
		setTimeout(resolve, 50);
		await promise;
	}
	console.warn("[demux] streamFrom exhausted all retries, fromSecs=", fromSecs);
}

/**
 * Track selector for `streamFrom`. `0` = front / track0, `1` = rear / track1.
 * Numeric encoding keeps runFeed's zip loop cheap (no string comparisons).
 */
export type PairedTrackIndex = 0 | 1;

export class PairedDemuxerBackend {
	private _gopSize: number | null = null;

	private constructor(
		private readonly sink0: EncodedPacketSink,
		private readonly sink1: EncodedPacketSink | null,
		// PAIRED_INVARIANT: single shared index — metas0 and metas1 are equal
		// by hardware guarantee, so only metas0 is kept.
		private readonly metas: FrameMeta[],
	) {}

	/**
	 * Build a paired backend from two mediabunny tracks.
	 *
	 * - Single-track (`track1 = null`): returns a backend that behaves like
	 *   `MediabunnyDemuxerBackend` but exposes the `PairedProducer`-shaped
	 *   `streamFrom(fromSecs, trackIndex)` signature. `trackIndex = 1` is
	 *   invalid in single-track mode.
	 * - Dual-track: drains both tracks in parallel, verifies the paired
	 *   invariant, and returns `"degraded"` when the check fails.
	 */
	static async create(
		track0: InputVideoTrack,
		track1: InputVideoTrack | null,
	): Promise<PairedDemuxerBackend | "degraded"> {
		const sink0 = new EncodedPacketSink(track0);
		if (track1 === null) {
			const metas = await drainMetas(sink0);
			return new PairedDemuxerBackend(sink0, null, metas);
		}

		const sink1 = new EncodedPacketSink(track1);
		const [metas0, metas1] = await Promise.all([
			drainMetas(sink0),
			drainMetas(sink1),
		]);
		if (verifyPairedInvariant(metas0, metas1) === "degraded") {
			return "degraded";
		}
		return new PairedDemuxerBackend(sink0, sink1, metas0);
	}

	get frameCount(): number {
		return this.metas.length;
	}

	get gopSize(): number {
		if (this._gopSize !== null) return this._gopSize;
		this._gopSize = this.inferGopSize();
		return this._gopSize;
	}

	get isDualTrack(): boolean {
		return this.sink1 !== null;
	}

	findSampleAtTime(timeSecs: number): number {
		const targetUs = timeSecs * 1_000_000;
		// Largest presentation index with tsUs <= targetUs (binary search).
		let lo = 0;
		let hi = this.metas.length - 1;
		let best = 0;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if (this.metas[mid].tsUs <= targetUs) {
				best = mid;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return best;
	}

	timeAtSample(index: number): number {
		const clamped = Math.max(0, Math.min(index, this.metas.length - 1));
		return this.metas[clamped].tsUs / 1_000_000;
	}

	indexForTimestampUs(tsUs: number): number {
		return presentationIndexForTimestamp(this.metas, tsUs);
	}

	distanceFromKeyframe(index: number): number {
		const clamped = Math.max(0, Math.min(index, this.metas.length - 1));
		for (let i = clamped; i >= 0; i--) {
			if (this.metas[i].isKey) return clamped - i;
		}
		return clamped;
	}

	/**
	 * Stream `EncodedVideoChunk`s from the selected track starting at the
	 * keyframe at/before `fromSecs`. In single-track mode, `trackIndex = 1`
	 * throws — the caller has misused the API.
	 */
	streamFrom(
		fromSecs: number | null,
		trackIndex: PairedTrackIndex,
	): AsyncGenerator<EncodedVideoChunk, void, unknown> {
		if (trackIndex === 0) return streamFromSink(this.sink0, fromSecs);
		if (this.sink1 === null) {
			throw new Error(
				"PairedDemuxerBackend.streamFrom(trackIndex=1) called on single-track backend",
			);
		}
		return streamFromSink(this.sink1, fromSecs);
	}

	private inferGopSize(): number {
		const count = Math.min(this.metas.length, 600);
		let lastKey = 0;
		const gaps: number[] = [];
		for (let i = 0; i < count; i++) {
			if (this.metas[i].isKey) {
				if (i > 0) gaps.push(i - lastKey);
				lastKey = i;
			}
		}
		if (gaps.length === 0) return 30;

		const freq = new Map<number, number>();
		for (const g of gaps) freq.set(g, (freq.get(g) ?? 0) + 1);
		let bestGap = 30;
		let bestCount = 0;
		for (const [gap, c] of freq) {
			if (c > bestCount) {
				bestCount = c;
				bestGap = gap;
			}
		}
		return bestGap;
	}
}
