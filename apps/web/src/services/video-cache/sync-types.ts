/**
 * Shared types for the paired video decode pipeline.
 *
 * The pipeline: PairedDemuxerBackend → PairedProducer → VideoCache → Compositor
 *
 * F0.4 removed the legacy FrameProducer × 2 fallback, so this file now only
 * carries the atomic pair FIFO entry consumed by PairedProducer. Snapshot
 * / decoded-frame / demuxer-interface types live next to their producers.
 */

/**
 * Paired FIFO entry — a single logical frame carrying both track VideoFrames
 * atomically, produced by PairedProducer's `commitPair`.
 *
 * PAIRED_INVARIANT: front and rear share `sampleIndex` and `timestampUs`
 * by hardware guarantee (§0.1). Single-track mode sets `frame1 = null`.
 * commitPair only pushes an entry when the mate frame is available (single-
 * track fires immediately, dual-track waits in staging).
 */
export interface PairFifoEntry {
	frame0: VideoFrame;
	frame1: VideoFrame | null;
	sampleIndex: number;
	timestampUs: number;
	durationUs: number;
}
