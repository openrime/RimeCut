/**
 * PAIRED_INVARIANT — dual-track hardware sync verification (§0.3).
 *
 * Panorama cameras (Insta360 X3/X4/ONE RS, GoPro MAX, DJI Osmo 360, etc.)
 * expose their front and rear fisheye sensors as two video tracks inside a
 * single container (`.insv` / `.osv` / `.360`). Both tracks are captured by
 * the same SoC on the same vsync trigger and encoded in the same session, so
 * they are guaranteed to share:
 *
 *   - frame count (within a ±2 tail-tolerance for last-flush drift)
 *   - fps + GOP structure
 *   - per-frame PTS
 *   - per-frame keyframe/delta type
 *
 * The PairedProducer simplification (§3) leans on this hardware guarantee:
 * one shared metas array, one FIFO, one lastDecodedIndex, one firstFrameReady.
 * F0.4: violating containers throw immediately — there is no legacy
 * fallback path.
 */

/**
 * Per-frame demux metadata shared with the FrameProducer.
 * Kept here (not in mediabunny-demuxer-backend, which was deleted) so that
 * PairedDemuxerBackend can consume the type without a cyclic import.
 */
export interface FrameMeta {
	/** Presentation timestamp in microseconds. */
	tsUs: number;
	/** Whether this frame is a keyframe. */
	isKey: boolean;
}

/**
 * Result of `verifyPairedInvariant`.
 * - `"ok"`      → PairedProducer path (main line, §3).
 * - `"degraded"` → init-pipeline throws an error surfacing to the caller.
 */
export type PairedInvariantResult = "ok" | "degraded";

/**
 * Number of leading frames sampled when checking PTS + keyframe alignment.
 *
 * Sized so the window includes at least the second potential keyframe
 * boundary: cameras with GOP=30 have keyframes at indices {0, 30, 60, ...};
 * a GOP=30 vs GOP=60 mismatch first shows at index 30, so the window must
 * extend past it. 60 catches both, keeps init cheap (metadata-only), and
 * still leaves margin for common panorama configurations (30–60 GOP).
 *
 * If future devices push GOP past 60, raise this and add a regression test.
 */
export const CODEC_PAIRING_SAMPLE_FRAMES = 60;

/**
 * Maximum |m0.length - m1.length| tolerated before we fall back. Panorama
 * cameras may drop the last frame of one track when the encoder session ends
 * mid-GOP; a 2-frame slack absorbs the common cases while still catching
 * hand-authored files with wildly mismatched lengths.
 */
const MAX_FRAME_COUNT_DIFF = 2;

/**
 * PTS delta tolerance per frame (microseconds). Panorama cameras drive both
 * sensor readouts from the same vsync — observed drift is <1μs. 500μs is
 * half a millisecond, well below one frame at 60fps (16 667μs) and small
 * enough that any real desync would blow past it.
 */
const MAX_PTS_DELTA_US = 500;

/**
 * Verify that two tracks' metadata arrays satisfy PAIRED_INVARIANT (§0.3).
 *
 * The check is intentionally cheap: only the leading window of frames is
 * scanned, since a real hardware-synced pair either matches immediately or
 * diverges from frame 0 (encoder session mismatch, mis-muxed container).
 */
export function verifyPairedInvariant(
	m0: FrameMeta[],
	m1: FrameMeta[],
): PairedInvariantResult {
	return verifyCodecTrackAdmission(
		{ frameCount: m0.length, head: m0 },
		{ frameCount: m1.length, head: m1 },
	);
}

export interface CodecTrackAdmission {
	readonly frameCount: number;
	readonly head: readonly FrameMeta[];
}

export function verifyCodecTrackAdmission(
	front: CodecTrackAdmission,
	rear: CodecTrackAdmission,
): PairedInvariantResult {
	if (
		!Number.isSafeInteger(front.frameCount) ||
		!Number.isSafeInteger(rear.frameCount) ||
		front.frameCount <= 0 ||
		rear.frameCount <= 0
	)
		return "degraded";
	if (Math.abs(front.frameCount - rear.frameCount) > MAX_FRAME_COUNT_DIFF)
		return "degraded";
	const n = Math.min(
		CODEC_PAIRING_SAMPLE_FRAMES,
		front.frameCount,
		rear.frameCount,
	);
	if (front.head.length < n || rear.head.length < n) return "degraded";
	for (let i = 0; i < n; i++) {
		if (
			!Number.isFinite(front.head[i].tsUs) ||
			!Number.isFinite(rear.head[i].tsUs) ||
			Math.abs(front.head[i].tsUs - rear.head[i].tsUs) > MAX_PTS_DELTA_US ||
			front.head[i].isKey !== rear.head[i].isKey
		)
			return "degraded";
	}
	return "ok";
}
