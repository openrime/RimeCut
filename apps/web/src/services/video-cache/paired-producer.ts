import { createPromiseResolvers } from "@/utils/promise";
import {
	createVideoDecoder,
	probeVideoDecoderConfig,
} from "@rimecut/provider-web-codec/prores";
import type { CodecVideoDecoder } from "@rimecut/provider-web-codec/prores";
import { PlaybackScheduler } from "./playback-scheduler";
import { CodecWorkQueue } from "@rimecut/api/shared";
/**
 * PairedProducer — F0.3-0.5 unified dual-track decode + sync + gate.
 *
 * Owns the entire single/dual-track decode pipeline for one media asset:
 *   - one PairedDemuxerBackend (shared metas by PAIRED_INVARIANT §0.1/§0.3)
 *   - one or two VideoDecoders (single-track = decoder1 null)
 *   - one stagingMap that pairs half-arrived frames by sampleIndex
 *   - one atomic PairFIFO (front + rear commit together)
 *   - one held frame ("lastPair") used by SyncBuffer's former peekCurrent path
 *   - one seek promise lifecycle (single firstFrameReady + clearFirstFrame
 *     resolve-on-all-exits) — eliminates D1/D6/D7 by construction (§4.5)
 *   - one runFeed with strict backpressure (§4.6 F8a — pending gate honored
 *     during seek as well, no seekAwaitIndex short-circuit)
 *   - one seek/scrubSeek path that replaces both SyncBuffer.scrubSeek and
 *     the old two-phase FrameProducer.seekTo
 *
 * The former `SyncBuffer` class is gone; VideoCache holds PairedProducer
 * directly. Single-track and dual-track share the same code path — they
 * differ only in whether `decoder1 / iterator1 / frame1` are populated.
 */

import { trackFrame, trackClose } from "./frame-leak-tracker";
import {
	getGpuMemoryBudget,
	registerPipeline,
	pipelineShareFor,
	unregisterPipeline,
	onPipelineBudgetChange,
} from "./gpu-budget";
import { decodingSampler } from "@/lib/status-bar/raf-sampler";
import type { PairedDemuxerBackend } from "./paired-demuxer-backend";
import type { PairFifoEntry } from "./sync-types";

// ── Tuning constants (§4.2) ──────────────────────────────────────────────

/** FIFO target = FIFO_TARGET_GOPS × demuxer.gopSize, capped by fifoCap. */
const FIFO_TARGET_GOPS = 3;

/** Minimum pair FIFO depth — even at 8K keep enough to absorb decode jitter. */
const FIFO_FLOOR = 4;

/**
 * Safety cap so a seek can't hang forever waiting for the target frame.
 * Same 8 s value as the legacy path; F0.4 D1 fix makes the timeout harmless
 * (clearFirstFrame(true) resolves the promise on the way out).
 */
const SEEK_TIMEOUT_MS = 8000;

const SEEK_BATCH_SIZE = 8;
const PLAYBACK_BATCH_SIZE = 4;

/**
 * Independent cap on in-flight decode() submissions per track. The
 * backpressure gate previously counted pending decodes as FIFO-equivalent
 * room, letting seek push up to fifoCap (37) decode() calls with zero
 * outputs — on 2880×2880 dual-track that materializes ~2 GB of GPU output
 * surfaces and wedges the D3D11 session in a surface-allocation deadlock
 * (no error, no output, pending frozen). Hardware pipelines are only a few
 * frames deep; outputs landing re-arm the feed via kickFeed, so throughput
 * is unaffected. The cap must allow the full GOP plus one packet: some
 * hardware decoders do not emit the first frame until they consume the
 * first post-GOP reference/reorder packet. A cap equal to gopSize silently
 * deadlocks the feed (Hero8 gop=10 observed pending0=10, FIFO=0).
 */
const MIN_INFLIGHT_DECODES = 8;

/**
 * FIFO depth during active scrubbing. Set to 1 so the feed loop stops
 * immediately after the target frame is decoded, freeing the HW decoder
 * for the next seek. Two-phase seek provides instant keyframe preview
 * (~50ms), so look-ahead is unnecessary during scrub.
 */
export const SCRUB_DEPTH = 1;

/** Held-window slack before a pull is treated as a backward jump. */
const BACKWARD_JUMP_TOLERANCE_US = 5_000;

let pipelineSeq = 0;

/** Maximum decoded frame bytes per FIFO entry, including driver padding. */
function pairedBytesPerFrame(
	config0: VideoDecoderConfig,
	config1: VideoDecoderConfig | null,
): number {
	return (
		decodedFrameBytes(config0) +
		(config1 === null ? 0 : decodedFrameBytes(config1))
	);
}

function decodedFrameBytes(config: VideoDecoderConfig): number {
	const width = config.codedWidth ?? 1920;
	const height = config.codedHeight ?? 1080;
	const isProres = ["apco", "apcs", "apcn", "apch", "ap4h", "ap4x"].includes(
		config.codec,
	);
	// 12-bit 4:4:4 with alpha uses four 16-bit planes in TurboRes.
	const bytesPerPixel = isProres ? 8 : 1.5;
	return Math.ceil(width * height * bytesPerPixel * 1.15);
}

/** Compute the paired FIFO hard cap from GPU budget and per-pair frame size. */
function computeFifoCap(
	config0: VideoDecoderConfig,
	config1: VideoDecoderConfig | null,
): number {
	const isProres = [config0, config1].some(
		(config) =>
			config !== null &&
			["apco", "apcs", "apcn", "apch", "ap4h", "ap4x"].includes(config.codec),
	);
	// §4.2 F3a: NV12 = w×h×1.5 + 15% driver padding (alignment, metadata).
	// The legacy `w * h * 3` was 2× over-estimate → halved fifoCap.
	const bytesPerPair = pairedBytesPerFrame(config0, config1);
	const budgetFrames = Math.floor(getGpuMemoryBudget() / bytesPerPair);
	return Math.max(isProres ? 1 : FIFO_FLOOR, budgetFrames);
}

// ── Types ────────────────────────────────────────────────────────────────

/**
 * PairedProducer runtime state. Reflects only the EXTERNAL playback intent
 * driven by PlaybackManager. Whether a seek is in flight is a separate
 * internal flag (`this.seeking`) so external state changes (play/pause)
 * during a scrubSeek cannot be silently overwritten by scrubSeek's `finally`.
 */
export type PairedProducerState = "paused" | "playing";

/**
 * A frame handed out through `pullAtTime` / `peekCurrent`. Preserves the
 * dual-track invariant: `frame1` is null in single-track mode and a
 * frame-locked mate in dual-track mode.
 */
export interface PairedFrameOutput {
	frame0: VideoFrame;
	frame1: VideoFrame | null;
	/** Presentation timestamp in seconds. */
	timestamp: number;
	/** Frame duration in seconds. */
	duration: number;
	sampleIndex: number;
}

/**
 * Acceleration probe chain for decoder configs. `prefer-hardware` is the
 * requested mode (set by init-pipeline), but GPU-less sessions reject it in
 * isConfigSupported while software decode of the same codec stays available.
 * Try the requested mode first, then degrade to the platform default and
 * software before declaring the codec unsupported.
 */
async function resolveDecoderConfig(
	base: VideoDecoderConfig,
	trackIndex: 0 | 1,
): Promise<VideoDecoderConfig> {
	const chain: Array<VideoDecoderConfig["hardwareAcceleration"]> = [
		base.hardwareAcceleration,
		"no-preference",
		"prefer-software",
	];
	const tried = new Set<string>();
	for (const mode of chain) {
		const label = mode ?? "default";
		if (tried.has(label)) continue;
		tried.add(label);
		const config: VideoDecoderConfig =
			mode === undefined
				? { ...base }
				: { ...base, hardwareAcceleration: mode };
		try {
			const support = await probeVideoDecoderConfig(config);
			if (support.supported) {
				if (label !== (base.hardwareAcceleration ?? "default")) {
					console.warn(
						`[PairedProducer] decoder${trackIndex} degraded ` +
							`${base.hardwareAcceleration ?? "default"} -> ${label} ` +
							`for ${base.codec}`,
					);
				}
				return config;
			}
		} catch {
			// Some engines throw on exotic configs; treat as unsupported and
			// continue down the chain.
		}
	}
	throw new Error(
		`Codec not supported: ${base.codec} ` +
			`(tried acceleration: ${[...tried].join(", ")})`,
	);
}

export function selectPairedVideoFrame(
	output: Pick<PairedFrameOutput, "frame0" | "frame1">,
	track: 0 | 1,
): VideoFrame | null {
	return track === 1 ? output.frame1 : output.frame0;
}

/** Snapshot of PairedProducer runtime state for telemetry / devtools. */
export interface PairedProducerSnapshot {
	fifoLen: number;
	fifoCap: number;
	fifoTarget: number;
	stagingSize: number;
	stagingCap: number;
	pending0: number;
	pending1: number;
	lastDecodedIndex: number;
	seeking: boolean;
	eos: boolean;
	evictCount: number;
	stallCount: number;
	feedTicks: number;
	msSinceLastPush: number;
	isDualTrack: boolean;
	state: PairedProducerState;
	outputCursor: number;
	hasHeldFrame: boolean;
	heldFrameIndex: number;
	fifoHeadIndex: number;
	fifoTailIndex: number;
	gpuBudgetMiB: number;
}

interface StagingSlot {
	frame0?: VideoFrame;
	frame1?: VideoFrame;
}

// ── Class ────────────────────────────────────────────────────────────────

export class PairedProducer {
	private decoder0: CodecVideoDecoder | null = null;
	private decoder1: CodecVideoDecoder | null = null;
	private iterator0: AsyncGenerator<EncodedVideoChunk, void, unknown> | null =
		null;
	private iterator1: AsyncGenerator<EncodedVideoChunk, void, unknown> | null =
		null;

	private readonly playbackSchedule = new PlaybackScheduler<PairFifoEntry>();
	private get fifo(): PlaybackScheduler<PairFifoEntry> {
		return this.playbackSchedule;
	}
	/**
	 * Half-arrived pairs waiting for their mate. Keyed by sampleIndex, in
	 * insertion (== presentation) order so `keys().next()` yields the oldest.
	 * §3.7.1 caps size via `stagingCap`.
	 */
	private staging = new Map<number, StagingSlot>();

	private pending0 = 0;
	private pending1 = 0;
	private decoder0NeedsKeyframe = true;
	private decoder1NeedsKeyframe = true;
	private targetDepth = 0;
	private eos = false;
	private eosFlushPromise: Promise<void> | null = null;
	private disposed = false;

	private feedLoop: Promise<void> | null = null;
	private abort = false;
	private seeking = false;

	/**
	 * The currently held frame pair — output to the compositor between
	 * advances. Held between `pullAtTime` calls so that scrubbing / stall
	 * scenarios can return the last successful frame instead of null.
	 */
	private heldPair: PairFifoEntry | null = null;
	private heldPairs: PairFifoEntry[] = [];
	private static readonly HELD_RING_CAP = 2;
	// PairedProducer has one seekResolve/seekAwaitIndex/feed state machine;
	// concurrent preview paths must not enter it at the same time.
	private readonly seekQueue = new CodecWorkQueue();

	/**
	 * Presentation state driving the pull path.
	 * - "playing": frame advances are gated by wall-clock (D2 workaround).
	 * - "paused":  frame advances happen on request (advanceTo / scrubSeek).
	 * - "seeking": pulls return the held frame; no advance; no pump.
	 * This replaces the former SyncBufferState field.
	 */
	private get state(): PairedProducerState {
		return this.playbackSchedule.playbackActive ? "playing" : "paused";
	}

	/**
	 * Presentation-index cursor. Advances one past the last dequeued frame's
	 * sampleIndex. Used to pick which FIFO head is the "next" frame.
	 */
	private outputCursor = 0;

	/** Target frame duration in ms (1000 / fps). */
	private readonly frameDurationMs: number;

	private seekAwaitIndex: number | null = null;
	/** GOP size — dual-seek window sizing. */
	private readonly gopSize: number;
	/** Registry identity for the global decode-budget share. */
	private readonly pipelineBudgetId: string;
	private readonly unsubscribeBudget: () => void;
	private seekResolve: (() => void) | null = null;

	firstFrameReady: Promise<void> | null = null;
	private firstFrameResolve: (() => void) | null = null;

	/** §3.7.7 #8: furthest decoded index seen by EITHER decoder. */
	private get workGeneration(): number {
		return this.playbackSchedule.workGeneration;
	}
	private lastDecodedIndex = -1;
	private lastDecodedIndex0 = -1;
	private lastDecodedIndex1 = -1;
	/** Furthest presentation index paired across active tracks. */
	private lastPairedIndex = -1;
	/** Keyframe presentation index anchored by an untouched `init(fromSecs)` stream. */
	private freshInitKeyframeIndex: number | null = null;
	private decoderGeneration = 0;
	/** Paused look-ahead was released; the next forward request must re-anchor. */
	private buffersReleased = false;

	// Telemetry counters (parallel to FrameProducer's for Step 0 dashboards).
	private evictCount = 0;
	private stallCount = 0;
	private feedTicks = 0;
	private lastPushWallTime = 0;

	/** Hard FIFO cap — shrinks when sibling pipelines attach/detach. */
	private fifoCap: number;
	private fifoTarget: number;
	/**
	 * Staging must hold every outstanding half-pair allowed by fifoCap. A smaller
	 * cap can evict the target when one hardware decoder runs ahead of its mate.
	 */
	private readonly stagingCap: number;
	/**
	 * Per-track cap on in-flight decode() submissions. Must be at least one
	 * full GOP: a hardware decoder (e.g. DXVA) won't emit the first frame
	 * until it has consumed an entire GOP, so a cap smaller than gopSize
	 * silently deadlocks the feed loop.
	 */
	private readonly maxInflightDecodes: number;

	constructor(
		private readonly demuxer: PairedDemuxerBackend,
		private readonly config0: VideoDecoderConfig,
		private readonly config1: VideoDecoderConfig | null,
		fps: number,
		private readonly onFrameAvailable?: () => void,
		private readonly cloneOutputFrames = false,
		/** Fires once after a failed decode pipeline is disposed; the owner should remove it so the next access rebuilds it. */
		private readonly onFatalDecoderError?: (err: DOMException) => void,
	) {
		this.gopSize = demuxer.gopSize;
		this.pipelineBudgetId = `pp-${++pipelineSeq}`;
		// Global VRAM fairness: the decode budget is device-global. Without
		// sharing, N timeline clips of one asset build N pipelines each sized
		// to the full budget (template scene: 3 x 246 NV12 frames ~ 3.2 GiB)
		// and OOM-kill the adapter. Register for a fair share.
		this.fifoCap = Math.min(
			computeFifoCap(config0, config1),
			registerPipeline(
				this.pipelineBudgetId,
				pairedBytesPerFrame(config0, config1),
			),
		);
		this.fifoTarget = Math.min(
			FIFO_TARGET_GOPS * demuxer.gopSize,
			this.fifoCap,
		);
		this.stagingCap = config1 === null ? 0 : this.fifoCap;
		this.maxInflightDecodes = Math.max(
			demuxer.gopSize + 1,
			MIN_INFLIGHT_DECODES,
		);
		this.frameDurationMs = 1000 / fps;
		// Shrink-only: growth beyond the initial share is not applied — the
		// conservative initial sizing already covers playback; shrinking is
		// what prevents the multi-pipeline OOM.
		this.unsubscribeBudget = onPipelineBudgetChange(() => {
			const fair = pipelineShareFor(this.pipelineBudgetId);
			if (fair >= this.fifoCap) return;
			this.fifoCap = fair;
			this.fifoTarget = Math.min(this.fifoTarget, fair);
		});
	}

	// ── Public API ────────────────────────────────────────────────────────

	/**
	 * Initialize a decoder session at its clip's source time. This is not a
	 * playback seek: the iterators are created at the source keyframe before
	 * the session enters playback, preserving the never-seek-while-playing
	 * invariant for independently keyed split clips.
	 */
	async init(fromSecs: number | null = null): Promise<void> {
		const w = this.config0.codedWidth ?? 0;
		const h = this.config0.codedHeight ?? 0;
		const mode = this.config1 === null ? "single" : "dual";
		console.log(
			`[PairedProducer] ${w}×${h} ${mode}-track` +
				` fifoTarget=${this.fifoTarget} fifoCap=${this.fifoCap}` +
				` stagingCap=${this.stagingCap} gop=${this.demuxer.gopSize}`,
		);
		this.decoder0 = await this.createDecoder(0);
		if (this.config1 !== null) {
			this.decoder1 = await this.createDecoder(1);
		}
		this.iterator0 = this.demuxer.streamFrom(fromSecs, 0);
		if (this.config1 !== null) {
			this.iterator1 = this.demuxer.streamFrom(fromSecs, 1);
		}
		this.freshInitKeyframeIndex = this.keyframeIndexForInit(fromSecs);
	}

	private keyframeIndexForSample(sampleIndex: number): number {
		if (this.demuxer.frameCount <= 0) return 0;
		const clamped = Math.max(
			0,
			Math.min(sampleIndex, this.demuxer.frameCount - 1),
		);
		return clamped - this.demuxer.distanceFromKeyframe(clamped);
	}

	private keyframeIndexForInit(fromSecs: number | null): number | null {
		if (this.demuxer.frameCount <= 0) return null;
		if (fromSecs === null) return 0;
		return this.keyframeIndexForSample(this.demuxer.findSampleAtTime(fromSecs));
	}

	/**
	 * Keep the FIFO filled up to `depth`. Fire-and-forget — kicks the async
	 * feed loop if idle. Never flushes or seeks. Depth defaults to fifoTarget
	 * for normal pumping; SyncBuffer passes SCRUB_DEPTH during scrub (§4.4 F5)
	 * and F8b will introduce an `activeClip` short-circuit for non-active
	 * pipelines.
	 */
	pump(depth?: number): void {
		// The pump loop must not run reentrantly during a seek: seekTo's full
		// reset owns the iterators + decoder state exclusively. `this.seeking`
		// is the single internal signal — external `state` (play/pause) is a
		// separate concern and gets consulted independently.
		if (this.abort && !this.seeking) this.abort = false;
		if (this.seeking || this.disposed) return;
		this.targetDepth = depth ?? this.fifoTarget;
		if (!this.feedLoop) {
			this.feedLoop = this.runFeed().finally(() => {
				this.feedLoop = null;
			});
		}
	}

	/**
	 * Seek to a presentation index. Two paths:
	 *   1. P0 fast-path (§3.4): target ahead of `lastDecodedIndex` within the
	 *      same GOP — drain stale FIFO entries and staging, continue decoding.
	 *   2. Full reset: abort feed loop, reset both decoders, restart the
	 *      iterators from the keyframe at/before target.
	 *
	 * In both paths `clearFirstFrame(true)` in the `finally` block guarantees
	 * that any awaiter of `firstFrameReady` unblocks — this is the structural
	 * D1 fix (§4.5).
	 */
	async seekTo(targetIndex: number, seekDepth?: number): Promise<void> {
		if (
			this.disposed ||
			(this.decoder0 === null && !this.buffersReleased && !this.seekQueue.busy)
		)
			return;
		await this.seekQueue.runLatest(
			() => this.seekToRequest(targetIndex, seekDepth),
			undefined,
		);
		await this.seekQueue.drain();
	}

	private async seekToRequest(
		targetIndex: number,
		seekDepth?: number,
	): Promise<void> {
		if (this.disposed || (this.decoder0 === null && !this.buffersReleased))
			return;
		await this.seekToOnce(targetIndex, seekDepth);
	}

	private async seekToOnce(
		targetIndex: number,
		seekDepth?: number,
	): Promise<void> {
		if (
			!this.buffersReleased &&
			this.decoder0 !== null &&
			this.decoder0.state === "configured" &&
			(this.decoder1 === null || this.decoder1.state === "configured") &&
			this.iterator0 !== null
		) {
			if (
				this.fifo.length > 0 &&
				targetIndex >= this.fifo[0].sampleIndex &&
				targetIndex <= this.fifo[this.fifo.length - 1].sampleIndex
			) {
				try {
					while (
						this.fifo.length > 0 &&
						this.fifo[0].sampleIndex < targetIndex
					) {
						const old = this.fifo.dequeue();
						if (old !== undefined) this.closePair(old.frame0, old.frame1);
					}
					this.dropStagingBelow(targetIndex);
				} finally {
					this.clearFirstFrame(true);
					this.seeking = false;
				}
				return;
			}

			// Reuse the freshly initialized decoder/iterator pair when init(fromSecs)
			// already anchored at targetIndex's keyframe and no packets were consumed.
			const canUseFreshInit =
				this.lastPairedIndex < 0 &&
				this.freshInitKeyframeIndex !== null &&
				!this.abort &&
				!this.eos &&
				this.feedLoop === null &&
				this.feedTicks === 0 &&
				this.pending0 === 0 &&
				this.pending1 === 0 &&
				this.staging.size === 0 &&
				targetIndex >= this.freshInitKeyframeIndex &&
				this.keyframeIndexForSample(targetIndex) ===
					this.freshInitKeyframeIndex;

			// Preserve the current decode stream for a forward seek in the same GOP
			// or small sequential forward stride, keyed by paired progress so one
			// dual-track decoder running ahead into staging never triggers reset.
			const gap = targetIndex - this.lastPairedIndex;
			const streamHasRemainingWork =
				!this.eos ||
				this.eosFlushPromise !== null ||
				this.pending0 > 0 ||
				this.pending1 > 0 ||
				this.staging.has(targetIndex);
			const canAdvanceActiveStream =
				this.lastPairedIndex >= 0 &&
				targetIndex > this.lastPairedIndex &&
				streamHasRemainingWork &&
				(gap <= PLAYBACK_BATCH_SIZE ||
					this.demuxer.distanceFromKeyframe(targetIndex) >= gap);

			if (canUseFreshInit || canAdvanceActiveStream) {
				// A prior cancelPendingDecode() (service-level discontinuous
				// seek) leaves `abort = true` with no owner. Only the full-reset
				// path and playback pump() ever clear it; a P0 fast-path seek
				// that starts a fresh feed would exit immediately on
				// `!this.abort` and stall the producer (observed as 8s seek
				// TIMEOUT with feedLoopActive false, pending 0). This seek
				// supersedes the cancellation: take ownership of the flag.
				this.freshInitKeyframeIndex = null;
				this.abort = false;
				this.seeking = true;
				try {
					while (
						this.fifo.length > 0 &&
						this.fifo[0].sampleIndex < targetIndex
					) {
						const old = this.fifo.dequeue();
						if (old !== undefined) this.closePair(old.frame0, old.frame1);
					}
					this.dropStagingBelow(targetIndex);
					if (this.fifo.length > 0 && this.fifo[0].sampleIndex >= targetIndex) {
						return;
					}
					await this.waitForTarget(targetIndex, seekDepth);
				} finally {
					this.clearFirstFrame(true);
					this.seeking = false;
				}
				return;
			}
		}

		// ── Full reset ──────────────────────────────────────────
		await this.fullResetSeek(targetIndex, seekDepth);
	}

	/**
	 * Close both decoders and iterators, restart the streams from the
	 * keyframe at/before `targetIndex`, and wait for the target. Used both as
	 * the default seek path (backward/cross-GOP) and as the one-shot recovery
	 * for a P0 fast-path seek stalled by a wedged hardware decode session.
	 */
	private async fullResetSeek(
		targetIndex: number,
		seekDepth?: number,
	): Promise<void> {
		if (this.disposed || (this.decoder0 === null && !this.buffersReleased))
			return;
		const workGeneration = this.playbackSchedule.beginWork();
		this.decoderGeneration++;
		this.abort = true;
		if (this.iterator0 !== null) {
			void this.iterator0.return(undefined);
			this.iterator0 = null;
		}
		if (this.iterator1 !== null) {
			void this.iterator1.return(undefined);
			this.iterator1 = null;
		}
		if (this.decoder0 !== null && this.decoder0.state !== "closed") {
			try {
				this.decoder0.close();
			} catch {
				/* ignore */
			}
		}
		if (this.decoder1 !== null && this.decoder1.state !== "closed") {
			try {
				this.decoder1.close();
			} catch {
				/* ignore */
			}
		}
		this.decoder0 = null;
		this.decoder1 = null;
		if (this.feedLoop !== null) await this.feedLoop;
		if (this.disposed || this.workGeneration !== workGeneration) return;
		this.abort = false;
		this.seeking = true;
		try {
			// Iterator and decoder shutdown already happened before awaiting the
			// active feed loop above. This ordering matches the pre-PairedProducer
			// FrameProducer seek path and is required to unblock an iterator.next()
			// stalled on a B-frame packet stream.

			this.flushFifoAndStaging();
			this.pending0 = 0;
			this.pending1 = 0;
			this.eos = false;
			this.eosFlushPromise = null;
			this.lastDecodedIndex = -1;
			this.lastDecodedIndex0 = -1;
			this.lastDecodedIndex1 = -1;
			this.lastPairedIndex = -1;
			this.freshInitKeyframeIndex = null;
			this.decoder0NeedsKeyframe = true;
			try {
				const decoder = await this.createDecoder(0);
				if (this.disposed || this.workGeneration !== workGeneration) {
					decoder.close();
					return;
				}
				this.decoder0 = decoder;
			} catch (err) {
				if (this.disposed || this.workGeneration !== workGeneration) return;
				console.error(
					`[PairedProducer] decoder0 rebuild failed during seek:`,
					err,
				);
				this.failDecoder(err);
				return;
			}
			if (this.workGeneration !== workGeneration) return;
			if (this.config1 !== null) {
				this.decoder1NeedsKeyframe = true;
				try {
					const decoder = await this.createDecoder(1);
					if (this.disposed || this.workGeneration !== workGeneration) {
						decoder.close();
						return;
					}
					this.decoder1 = decoder;
				} catch (err) {
					if (this.disposed || this.workGeneration !== workGeneration) return;
					console.error(
						`[PairedProducer] decoder1 rebuild failed during seek:`,
						err,
					);
					this.failDecoder(err);
					return;
				}
				if (this.workGeneration !== workGeneration) return;
			}
			this.buffersReleased = false;

			// PAIRED_INVARIANT: single demuxer → both iterators start from the
			// same keyframe time (the tracks are hardware-synced: identical
			// frame counts and keyframe positions by container guarantee).
			const targetSecs = this.demuxer.timeAtSample(targetIndex);
			this.iterator0 = this.demuxer.streamFrom(targetSecs, 0);
			if (this.decoder1 !== null) {
				this.iterator1 = this.demuxer.streamFrom(targetSecs, 1);
			}

			await this.waitForTarget(targetIndex, seekDepth);
			if (this.workGeneration !== workGeneration) return;
			while (this.fifo.length > 0 && this.fifo[0].sampleIndex < targetIndex) {
				const old = this.fifo.dequeue();
				if (old !== undefined) this.closePair(old.frame0, old.frame1);
			}
		} finally {
			this.clearFirstFrame(true);
			if (this.workGeneration === workGeneration) this.seeking = false;
		}
	}

	// ── High-level pull API (replaces SyncBuffer.pull*/advanceTo/peekCurrent) ──

	setState(state: PairedProducerState): void {
		this.playbackSchedule.setPlaybackActive(state === "playing");
	}

	get currentState(): PairedProducerState {
		return this.state;
	}

	get cursor(): number {
		return this.outputCursor;
	}

	/**
	 * The currently held frame pair. Never advances. Returns null if no frame
	 * has been committed yet.
	 */
	peekCurrent(): PairedFrameOutput | null {
		return this.heldPair !== null ? entryToOutput(this.heldPair) : null;
	}

	/** Read the next sequential pair without moving the timeline decoder. */
	peekNextPair(frontPtsUs: number): PairedFrameOutput | null {
		const held = this.heldPair;
		const next = this.fifo[0];
		if (
			this.seeking ||
			!held ||
			held.frame0.timestamp !== frontPtsUs ||
			!next?.frame1 ||
			next.sampleIndex !== held.sampleIndex + 1
		) {
			return null;
		}
		return entryToOutput(next);
	}

	/** The currently held frame's rear track (dual-track only). */
	get currentRear(): VideoFrame | null {
		return this.heldPair?.frame1 ?? null;
	}

	/**
	 * Returns the paired frame output (with rear frame) matching the requested
	 * presentation time from the ring of recently held pairs.
	 */
	getRearPairAtTime(timeSecs: number): PairedFrameOutput | null {
		for (let i = this.heldPairs.length - 1; i >= 0; i--) {
			const entry = this.heldPairs[i];
			if (!entry.frame1) continue;
			const ts = entry.timestampUs / 1_000_000;
			const dur = entry.durationUs / 1_000_000;
			if (timeSecs >= ts - 0.001 && timeSecs < ts + dur) {
				return entryToOutput(entry);
			}
		}
		let best: PairFifoEntry | null = null;
		let bestDist = Infinity;
		for (let i = this.heldPairs.length - 1; i >= 0; i--) {
			const entry = this.heldPairs[i];
			if (!entry.frame1) continue;
			const ts = entry.timestampUs / 1_000_000;
			const dist = Math.abs(ts - timeSecs);
			if (dist < bestDist) {
				bestDist = dist;
				best = entry;
			}
		}
		if (best !== null && bestDist <= 0.1) {
			return entryToOutput(best);
		}
		return this.heldPair !== null && this.heldPair.frame1 !== null
			? entryToOutput(this.heldPair)
			: null;
	}

	/**
	 * Whether the held frame's presentation window covers `timeSecs`. Used
	 * by the paused / scrub tier-1 fast-path to skip a re-seek.
	 */
	frameCoversTime(timeSecs: number): boolean {
		const head = this.heldPair;
		if (head === null) return false;
		const ts = head.timestampUs / 1_000_000;
		const dur =
			head.durationUs > 0
				? head.durationUs / 1_000_000
				: this.frameDurationMs / 1000;
		if (dur <= 0) return false;
		// Sample 0 covers `[0, ts + dur)` when the stream starts with a positive
		// first presentation timestamp (e.g. B-frame reorder or MP4 edit-list offset).
		const start = head.sampleIndex === 0 && ts > 0 ? 0 : ts;
		return timeSecs >= start && timeSecs < ts + dur;
	}

	frameCoversTimeLoose(timeSecs: number): boolean {
		const head = this.heldPair;
		if (head === null) return false;
		const ts = head.timestampUs / 1_000_000;
		const dur =
			head.durationUs > 0
				? head.durationUs / 1_000_000
				: this.frameDurationMs / 1000;
		return timeSecs >= ts - dur && timeSecs < ts + dur * 2;
	}

	/**
	 * Whether a playback pull at `timeSecs` cannot be served by this
	 * session's decode stream. True when the request is behind the earliest
	 * coverable position (held frame or FIFO head) — the sequential-stream
	 * contract is broken and only a seek can re-anchor the pipeline.
	 *
	 * The 9/26 pullAtTime change removed the in-producer backward gate
	 * (re-anchor seeks starved cold-start pipelines). This predicate moves
	 * the decision to the caller: VideoCache's playing branch schedules an
	 * async seek instead of silently serving tail frames forever.
	 */
	needsReanchor(timeSecs: number): boolean {
		if (this.seeking || this.seekQueue.busy) return false;
		if (this.buffersReleased) return true;
		if (this.heldPair === null) return false;
		if (this.heldPair.sampleIndex === 0 && timeSecs >= 0) {
			return false;
		}
		if (this.fifo.length > 0) {
			const headSecs = this.fifo[0].timestampUs / 1_000_000;
			if (timeSecs >= headSecs - BACKWARD_JUMP_TOLERANCE_US / 1_000_000) {
				return false;
			}
		}
		const heldStart = this.heldPair.timestampUs / 1_000_000;
		return timeSecs < heldStart - BACKWARD_JUMP_TOLERANCE_US / 1_000_000;
	}

	/**
	 * Try to advance the held frame to the frame at `timeSecs` synchronously
	 * by draining the FIFO. Returns true if the held pair was updated. Caller
	 * falls back to async `scrubSeek` when this returns false.
	 */
	advanceTo(timeSecs: number): boolean {
		if (this.seeking) return false;
		const targetIdx = this.demuxer.findSampleAtTime(timeSecs);
		if (!this.drainTo(targetIdx)) return false;
		const entry = this.dequeueEntry();
		if (entry === null) return false;
		this.installHeld(entry);
		return true;
	}

	/**
	 * Pull the frame for `timeSecs` during playback.
	 *
	 * - seeking → return held (never advance).
	 * - held frame already covers `timeSecs` → return held (no advance needed).
	 * - FIFO head is at/past the target → dequeue, install as held.
	 * - FIFO not ready → pump and return held (decoder pacing).
	 *
	 * The "covers time" check replaces the old wall-clock gate: instead of
	 * gating on `performance.now() - lastAdvance < frameDurationMs` (which
	 * drifts vs rAF cadence on non-integer fps), we gate on whether the
	 * requested time has moved past the current frame's window. This makes
	 * PlaybackManager the single clock source.
	 *
	 * A backward jump (requested time before the held frame's window with a
	 * non-empty decode stream ahead) returns null WITHOUT dequeuing: the
	 * sequential stream cannot serve it, and the caller must re-seek before
	 * playback resumes. Without this gate a clip boundary that rewinds source
	 * time keeps presenting the previous clip's tail frames.
	 */
	/**
	 * Re-anchor a paused-and-released pipeline when playback resumes so active
	 * render pulls never have to trigger an implicit seek in the hot loop.
	 */
	resumeReleasedPlayback(): Promise<void> | null {
		if (
			this.disposed ||
			!this.buffersReleased ||
			this.heldPair === null ||
			this.seeking ||
			this.seekQueue.busy
		) {
			return null;
		}
		const anchorIndex = this.heldPair.sampleIndex;
		return this.seekTo(anchorIndex, this.fifoTarget).then(() => {
			if (this.disposed) return;
			if (this.heldPair?.sampleIndex === anchorIndex) {
				this.outputCursor = anchorIndex + 1;
				for (const duplicate of this.fifo.discardUntil(
					(entry) => entry.sampleIndex > anchorIndex,
				)) {
					this.closePair(duplicate.frame0, duplicate.frame1);
				}
			}
			if (this.state === "playing" && !this.buffersReleased) {
				this.pump(this.fifoTarget);
			}
		});
	}

	pullAtTime(timeSecs: number): PairedFrameOutput | null {
		if (this.seeking || this.seekQueue.busy) {
			return this.heldPair !== null ? entryToOutput(this.heldPair) : null;
		}
		if (this.frameCoversTime(timeSecs)) {
			return this.heldPair !== null ? entryToOutput(this.heldPair) : null;
		}
		// Sub-tolerance backward clock jitter (within BACKWARD_JUMP_TOLERANCE_US
		// behind the held frame): keep presenting the held frame instead of
		// prematurely dequeuing frame N+1.
		if (this.heldPair !== null) {
			const heldStart = this.heldPair.timestampUs / 1_000_000;
			if (
				timeSecs < heldStart &&
				timeSecs >= heldStart - BACKWARD_JUMP_TOLERANCE_US / 1_000_000
			) {
				return entryToOutput(this.heldPair);
			}
		}
		// Pre-9/26 behavior restored: no backward-jump early-return.
		// Returning null here forced the caller (VideoCache playing branch)
		// to issue a re-anchor seek, which collapsed in drainSeekQueue onto
		// fullResetSeek and starved cold-start pipelines (HEVC 4K Main10
		// L186.80 / L153.80 observed to never emit first frame). On a true
		// clip-boundary rewind the sequential path below returns a stale
		// held/tail frame for a few frames until the FIFO naturally catches
		// up — an edge case strictly less harmful than the cold-start storm.
		if (!this.prepareHead(this.outputCursor)) {
			this.pump();
			return this.heldPair !== null ? entryToOutput(this.heldPair) : null;
		}
		const entry = this.dequeueEntry();
		if (entry === null) {
			return this.heldPair !== null ? entryToOutput(this.heldPair) : null;
		}
		this.installHeld(entry);
		return entryToOutput(entry);
	}

	/**
	 * Timeline-scrub seek. Combines the former SyncBuffer.scrubSeek two-phase
	 * flow with PairedProducer.seekTo. Shared scheduler intent marks the call
	 * as scrubbing while the externally owned play/pause state stays intact.
	 */
	async scrubSeek(
		timeSecs: number,
		seekDepth?: number,
		onPreview?: () => void,
	): Promise<PairedFrameOutput | null> {
		const releaseScrub = this.playbackSchedule.beginScrubbing();
		try {
			return await this.scrubSeekInternal(timeSecs, seekDepth, onPreview);
		} finally {
			releaseScrub();
		}
	}

	private async scrubSeekInternal(
		timeSecs: number,
		seekDepth?: number,
		onPreview?: () => void,
	): Promise<PairedFrameOutput | null> {
		// scrubSeek does NOT mutate the externally owned play/pause state.
		// Internally, `seekTo` toggles
		// `this.seeking`; every `pullAtTime` / `advanceTo` / `pump` gate keys
		// off that flag. Pre-Rev-8.2 code wrote `state = "seeking"` here and
		// restored `prevState` in `finally`; if PlaybackManager ran
		// `setState("playing")` mid-scrubSeek it was silently clobbered on
		// the way out and the pipeline deadlocked in a stale state.
		const targetIdx = this.demuxer.findSampleAtTime(timeSecs);
		if (
			!this.buffersReleased &&
			this.heldPair !== null &&
			this.heldPair.sampleIndex === targetIdx
		) {
			this.outputCursor = targetIdx + 1;
			return entryToOutput(this.heldPair);
		}
		const drained = this.drainTo(targetIdx);
		if (!drained) {
			const seekPromise = this.seekTo(targetIdx, seekDepth);
			// Two-phase: Phase 1 awaits keyframe, notifies the render loop,
			// then Phase 2 waits for the exact target.
			if (seekDepth !== undefined && onPreview !== undefined) {
				const firstFrame = this.firstFrameReady;
				if (firstFrame !== null) {
					await Promise.race([firstFrame, seekPromise]);
					this.outputCursor = targetIdx;
					if (this.installHeadIfReady()) onPreview();
				}
			}
			await seekPromise;
		}
		this.outputCursor = targetIdx;
		this.installHeadIfReady();
		return this.heldPair !== null ? entryToOutput(this.heldPair) : null;
	}
	async sampleAt(timeSecs: number): Promise<PairedFrameOutput | null> {
		const targetIndex = this.demuxer.findSampleAtTime(timeSecs);
		if (this.heldPair?.sampleIndex === targetIndex) {
			return entryToOutput(this.heldPair);
		}
		for (let i = this.heldPairs.length - 1; i >= 0; i--) {
			const entry = this.heldPairs[i];
			if (entry.sampleIndex === targetIndex) {
				this.heldPair = entry;
				return entryToOutput(entry);
			}
		}

		const sequential =
			this.heldPair !== null &&
			targetIndex > this.heldPair.sampleIndex &&
			targetIndex - this.heldPair.sampleIndex <= PLAYBACK_BATCH_SIZE;
		const desiredDepth = sequential ? this.fifoTarget : SCRUB_DEPTH;

		const installBufferedTarget = (): PairedFrameOutput | null => {
			this.prepareHead(targetIndex);
			const head = this.peekEntry();
			if (head?.sampleIndex !== targetIndex) return null;
			const entry = this.dequeueEntry();
			if (entry === null) return null;
			this.installHeld(entry);
			return entryToOutput(entry);
		};

		const buffered = installBufferedTarget();
		if (buffered !== null) {
			if (sequential && !this.buffersReleased) {
				this.pump(this.fifoTarget);
			}
			return buffered;
		}

		await this.seekTo(targetIndex, desiredDepth);
		if (this.heldPair?.sampleIndex === targetIndex) {
			return entryToOutput(this.heldPair);
		}
		const resolved = installBufferedTarget();
		if (resolved !== null && sequential && !this.buffersReleased) {
			this.pump(this.fifoTarget);
		}
		return resolved;
	}

	// ── Low-level FIFO helpers (private) ─────────────────────────────────

	private peekEntry(): PairFifoEntry | null {
		return this.fifo.length > 0 ? this.fifo[0] : null;
	}

	private dequeueEntry(): PairFifoEntry | null {
		return this.fifo.length > 0 ? (this.fifo.dequeue() ?? null) : null;
	}

	/**
	 * Skip (close) any FIFO entries older than targetIndex; report whether
	 * the head is exactly at targetIndex (ready to dequeue). Does NOT dequeue.
	 */
	private prepareHead(targetIndex: number): boolean {
		for (const old of this.fifo.discardUntil(
			(entry) => entry.sampleIndex >= targetIndex,
		))
			this.closePair(old.frame0, old.frame1);
		return this.fifo.length > 0 && this.fifo[0].sampleIndex >= targetIndex;
	}

	/**
	 * Drain the FIFO to targetIndex, returning true iff the target sits at
	 * the head afterward.
	 */
	private drainTo(targetIndex: number): boolean {
		if (this.fifo.length === 0) return false;
		if (targetIndex < this.fifo[0].sampleIndex) return false;
		if (targetIndex > this.fifo[this.fifo.length - 1].sampleIndex) {
			return false;
		}
		for (const old of this.fifo.discardUntil(
			(entry) => entry.sampleIndex >= targetIndex,
		))
			this.closePair(old.frame0, old.frame1);
		return this.fifo.length > 0;
	}

	/**
	 * Install `entry` as the held pair, closing the previous held frames if
	 * they differ. `wallTime` (default: `performance.now()`) anchors the
	 * wall-clock gate.
	 */
	private installHeld(entry: PairFifoEntry): void {
		this.heldPair = entry;
		this.outputCursor = entry.sampleIndex + 1;
		if (!this.heldPairs.includes(entry)) {
			this.heldPairs.push(entry);
			while (this.heldPairs.length > PairedProducer.HELD_RING_CAP) {
				const oldest = this.heldPairs.shift();
				if (oldest !== undefined && oldest !== this.heldPair) {
					this.closePair(oldest.frame0, oldest.frame1);
				}
			}
		}
	}

	/**
	 * If the FIFO head satisfies `outputCursor <= head.sampleIndex`, dequeue
	 * and install it as held. Returns true if a new pair was installed.
	 */
	private installHeadIfReady(): boolean {
		if (!this.prepareHead(this.outputCursor)) return false;
		const entry = this.dequeueEntry();
		if (entry === null) return false;
		this.installHeld(entry);
		return true;
	}

	/**
	 * Release look-ahead after a paused seek while preserving the visible pair.
	 * Decoder-generation invalidation closes outputs already in flight; the next
	 * forward request must re-anchor from the held frame.
	 */
	releaseBuffers(): void {
		if (this.disposed || this.buffersReleased) return;
		this.buffersReleased = true;
		this.decoderGeneration++;
		this.cancelPendingDecode();
		for (const iterator of [this.iterator0, this.iterator1]) {
			if (iterator !== null) void iterator.return(undefined);
		}
		this.iterator0 = null;
		this.iterator1 = null;
		for (const decoder of [this.decoder0, this.decoder1]) {
			if (decoder === null || decoder.state === "closed") continue;
			try {
				decoder.close();
			} catch {
				/* ignore */
			}
		}
		this.decoder0 = null;
		this.decoder1 = null;
		this.pending0 = 0;
		this.pending1 = 0;
		this.lastDecodedIndex = -1;
		this.lastDecodedIndex0 = -1;
		this.lastDecodedIndex1 = -1;
		this.lastPairedIndex = -1;
		this.freshInitKeyframeIndex = null;
		this.flushFifoAndStaging();
		for (const entry of this.heldPairs) {
			if (entry !== this.heldPair) this.closePair(entry.frame0, entry.frame1);
		}
		this.heldPairs = this.heldPair === null ? [] : [this.heldPair];
	}

	// ── Test hooks / diagnostics (mirror low-level fifo state) ───────────

	get buffered(): number {
		return this.fifo.length;
	}

	/** Source-time (seconds) of the FIFO tail — the furthest buffered frame. */
	get fifoTailTimestamp(): number | null {
		if (this.fifo.length === 0) return null;
		return this.fifo[this.fifo.length - 1].timestampUs / 1_000_000;
	}

	get headIndex(): number {
		return this.fifo.length > 0 ? this.fifo[0].sampleIndex : -1;
	}

	/** Non-consuming view of the FIFO head. Used by tests. */
	peek(): PairFifoEntry | null {
		return this.peekEntry();
	}

	/** Consume the FIFO head without installing it as the held pair. Tests. */
	dequeue(): PairFifoEntry | null {
		return this.dequeueEntry();
	}

	get isEos(): boolean {
		return (
			this.eos &&
			this.fifo.length === 0 &&
			this.pending0 === 0 &&
			this.pending1 === 0
		);
	}

	/** Source input and decoder output are complete; FIFO frames may remain. */
	get isFeedEos(): boolean {
		return (
			this.eos &&
			this.eosFlushPromise === null &&
			this.pending0 === 0 &&
			this.pending1 === 0
		);
	}

	getSnapshot(): PairedProducerSnapshot {
		return {
			fifoLen: this.fifo.length,
			fifoCap: this.fifoCap,
			fifoTarget: this.fifoTarget,
			stagingSize: this.staging.size,
			stagingCap: this.stagingCap,
			pending0: this.pending0,
			pending1: this.pending1,
			lastDecodedIndex: this.lastDecodedIndex,
			seeking: this.seeking,
			eos: this.eos,
			evictCount: this.evictCount,
			stallCount: this.stallCount,
			feedTicks: this.feedTicks,
			msSinceLastPush:
				this.lastPushWallTime > 0
					? performance.now() - this.lastPushWallTime
					: -1,
			isDualTrack: this.decoder1 !== null,
			state: this.state,
			outputCursor: this.outputCursor,
			hasHeldFrame: this.heldPair !== null,
			heldFrameIndex: this.heldPair?.sampleIndex ?? -1,
			fifoHeadIndex: this.fifo[0]?.sampleIndex ?? -1,
			fifoTailIndex: this.fifo.at(-1)?.sampleIndex ?? -1,
			gpuBudgetMiB: getGpuMemoryBudget() / (1024 * 1024),
		};
	}

	private readonly iteratorRetirements: Promise<unknown>[] = [];

	/** Drain decoder/feed IO before its owning Input or GPU namespace closes. */
	async release(): Promise<void> {
		this.dispose();
		const results = await Promise.allSettled([
			this.seekQueue.drain(),
			...(this.feedLoop ? [this.feedLoop] : []),
			...(this.eosFlushPromise ? [this.eosFlushPromise] : []),
			...this.iteratorRetirements,
		]);
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length)
			throw new AggregateError(failures, "Web codec drain failed");
	}

	dispose(): void {
		if (this.disposed) return;
		this.unsubscribeBudget();
		unregisterPipeline(this.pipelineBudgetId);
		this.disposed = true;
		this.playbackSchedule.invalidateWork();
		this.decoderGeneration++;
		this.abort = true;
		this.seeking = false;
		this.seekAwaitIndex = null;
		this.seekQueue.invalidate();
		this.freshInitKeyframeIndex = null;
		// §3.7.7 #7: unblock any external await on firstFrameReady.
		this.clearFirstFrame(true);
		if (this.seekResolve !== null) {
			const r = this.seekResolve;
			this.seekResolve = null;
			r();
		}
		if (this.iterator0 !== null) {
			this.iteratorRetirements.push(this.iterator0.return(undefined));
			this.iterator0 = null;
		}
		if (this.iterator1 !== null) {
			this.iteratorRetirements.push(this.iterator1.return(undefined));
			this.iterator1 = null;
		}
		this.flushFifoAndStaging();
		for (const entry of this.heldPairs) {
			if (entry !== this.heldPair) {
				this.closePair(entry.frame0, entry.frame1);
			}
		}
		this.heldPairs = [];
		if (this.heldPair !== null) {
			this.closePair(this.heldPair.frame0, this.heldPair.frame1);
			this.heldPair = null;
		}
		this.pending0 = 0;
		this.pending1 = 0;
		if (this.decoder0 !== null && this.decoder0.state !== "closed") {
			try {
				this.decoder0.close();
			} catch {
				/* ignore */
			}
		}
		if (this.decoder1 !== null && this.decoder1.state !== "closed") {
			try {
				this.decoder1.close();
			} catch {
				/* ignore */
			}
		}
		this.decoder0 = null;
		this.decoder1 = null;
	}

	/** Cancel staged decode without publishing any in-flight seek result. */
	cancelPendingDecode(): void {
		this.seekQueue.invalidate();
		this.playbackSchedule.invalidateWork();
		this.freshInitKeyframeIndex = null;
		this.abort = true;
		this.seeking = false;
		this.clearFirstFrame(true);
		const resolve = this.seekResolve;
		this.seekResolve = null;
		this.seekAwaitIndex = null;
		resolve?.();
	}

	// ── Internal ──────────────────────────────────────────────────────────

	/**
	 * Wait for a frame with `sampleIndex >= targetIndex` to arrive in the
	 * FIFO, or SEEK_TIMEOUT_MS to elapse. Creates `firstFrameReady` lazily so
	 * external `await` sees a Promise, and sets up `seekResolve` for the exact
	 * target. Both promises are cleared by the caller's `finally` block.
	 */
	private async waitForTarget(
		targetIndex: number,
		seekDepth?: number,
	): Promise<void> {
		const { promise: firstFrame, resolve: resolveFirst } =
			createPromiseResolvers<void>();
		this.firstFrameResolve = resolveFirst;
		this.firstFrameReady = firstFrame;

		const { promise: ready, resolve: resolveReady } =
			createPromiseResolvers<void>();
		this.seekAwaitIndex = targetIndex;
		this.seekResolve = resolveReady;
		this.targetDepth = seekDepth ?? this.fifoTarget;

		// Fast path: the target (or something past it) is already in the
		// FIFO. Nothing new will be decoded, so no commitPair would ever fire
		// seekResolve — resolve immediately instead of racing the 8s timer.
		if (
			this.fifo.some((entry) => entry.sampleIndex >= targetIndex) ||
			this.isFeedEos
		) {
			this.seekAwaitIndex = null;
			this.seekResolve = null;
			return;
		}

		if (this.feedLoop === null) {
			this.feedLoop = this.runFeed().finally(() => {
				this.feedLoop = null;
			});
		}

		const { promise: timeout, resolve: fire } = createPromiseResolvers<void>();
		const timer = setTimeout(fire, SEEK_TIMEOUT_MS);
		const t0 = performance.now();
		await Promise.race([ready, timeout]);
		clearTimeout(timer);
		const elapsed = performance.now() - t0;

		if (this.seekAwaitIndex !== null) {
			console.warn("[PairedProducer] seek TIMEOUT", {
				targetIndex,
				elapsedMs: Math.round(elapsed),
				lastDecodedIndex: this.lastDecodedIndex,
				fifoLen: this.fifo.length,
				stagingSize: this.staging.size,
				pending0: this.pending0,
				pending1: this.pending1,
				eos: this.eos,
				feedLoopActive: this.feedLoop !== null,
				decoder0State: this.decoder0?.state ?? "null",
				decoder1State: this.decoder1?.state ?? "null",
				// decodeQueueSize distinguishes "decoder accepted chunks but
				// produces nothing" (platform) from "decode() stopped being
				// called / chunks never enqueued" (JS logic).
				decodeQueue0: this.decoder0?.decodeQueueSize,
				decodeQueue1: this.decoder1?.decodeQueueSize,
				iter0Alive: this.iterator0 !== null,
				iter1Alive: this.iterator1 !== null,
			});
		} else if (elapsed > 500) {
			console.warn("[PairedProducer] seek slow", {
				targetIndex,
				elapsedMs: Math.round(elapsed),
				lastDecodedIndex: this.lastDecodedIndex,
				fifoLen: this.fifo.length,
				pending0: this.pending0,
				pending1: this.pending1,
			});
		}

		this.seekAwaitIndex = null;
		this.seekResolve = null;
	}

	/**
	 * Single feed loop. Zips both iterators when dual-track, so packets are
	 * pulled in matching decode order (PAIRED_INVARIANT §0.1).
	 *
	 * §4.6 F8a: the `pending` gate is honored regardless of seek state — no
	 * `seekAwaitIndex !== null` short-circuit. When runFeed exits the seek
	 * path pending is bounded by `targetDepth` (typically SCRUB_DEPTH = 1).
	 */
	private async runFeed(): Promise<void> {
		if (this.decoder0 === null || this.iterator0 === null) return;
		const feedGeneration = this.workGeneration;
		const iter0 = this.iterator0;
		const iter1 = this.iterator1;
		try {
			while (
				!this.disposed &&
				!this.abort &&
				this.workGeneration === feedGeneration &&
				!this.eos &&
				this.decoder0.state === "configured" &&
				(this.decoder1 === null || this.decoder1.state === "configured") &&
				// Backpressure gate. During seek (`seekAwaitIndex !== null`) allow
				// the FIFO to fill up to `fifoCap` — commitPair evicts stale
				// pre-target entries so decode can keep advancing toward the
				// seek target. During playback the tighter `targetDepth` keeps
				// GPU memory bounded. See §4.6 F8a + D9 self-heal (F0.6).
				this.fifo.length + Math.max(this.pending0, this.pending1) <
					(this.seekAwaitIndex !== null ? this.fifoCap : this.targetDepth) &&
				// In-flight decodes obey MAX_INFLIGHT_DECODES: pending outputs
				// are GPU surface allocations, not FIFO room (see constant).
				Math.max(this.pending0, this.pending1) < this.maxInflightDecodes
			) {
				const baseBatch =
					this.seekAwaitIndex !== null ? SEEK_BATCH_SIZE : PLAYBACK_BATCH_SIZE;
				// §4.2 F3d: cap batch to available room so we never overshoot
				// fifoCap and trigger unnecessary evictions.
				const room =
					(this.seekAwaitIndex !== null ? this.fifoCap : this.targetDepth) -
					this.fifo.length -
					Math.max(this.pending0, this.pending1);
				const batchLimit = Math.max(1, Math.min(baseBatch, room));
				for (let i = 0; i < batchLimit; i++) {
					this.freshInitKeyframeIndex = null;
					this.feedTicks++;
					const nextP1 =
						iter1 !== null
							? iter1.next()
							: Promise.resolve({ value: null, done: true } as const);
					const [r0, r1] = await Promise.all([iter0.next(), nextP1]);
					if (this.workGeneration !== feedGeneration || this.abort) return;
					if (r0.done || (this.decoder1 !== null && r1.done)) {
						this.eos = true;
						this.eosFlushPromise ??= this.flushDecodersAtEos();
						await this.eosFlushPromise;
						if (this.workGeneration !== feedGeneration || this.abort) return;
						this.eosFlushPromise = null;
						this.finishEosIfDrained();
						return;
					}
					if (this.workGeneration !== feedGeneration || this.abort) return;
					if (this.disposed || this.decoder0.state !== "configured") {
						return;
					}
					const chunk0 = r0.value;
					const chunk1 = r1.value;
					if (
						(chunk0 !== undefined &&
							this.decoder0NeedsKeyframe &&
							chunk0.type !== "key") ||
						(chunk1 !== null &&
							chunk1 !== undefined &&
							this.decoder1NeedsKeyframe &&
							chunk1.type !== "key")
					) {
						continue;
					}
					if (chunk0 !== undefined) {
						this.pending0++;
						this.decoder0.decode(chunk0);
						this.decoder0NeedsKeyframe = false;
					}
					if (
						this.decoder1 !== null &&
						chunk1 !== null &&
						chunk1 !== undefined
					) {
						this.pending1++;
						this.decoder1.decode(chunk1);
						this.decoder1NeedsKeyframe = false;
					}
					// Inner-loop backpressure: without this the batch keeps
					// decoding past the gate before the outer while re-checks.
					const effectiveCap =
						this.seekAwaitIndex !== null ? this.fifoCap : this.targetDepth;
					if (
						this.fifo.length + Math.max(this.pending0, this.pending1) >=
							effectiveCap ||
						Math.max(this.pending0, this.pending1) >= this.maxInflightDecodes
					) {
						break;
					}
					// Bail out of the batch if seek target just landed.
					if (this.seekAwaitIndex === null && this.seeking) break;
				}
			}
		} catch (err) {
			const staleOrCancelled =
				this.disposed || this.abort || this.workGeneration !== feedGeneration;
			if (staleOrCancelled) return;
			console.error("[PairedProducer] feed error:", err);
			this.failDecoder(err);
		}
	}

	private failDecoder(err: unknown): void {
		if (this.disposed) return;
		const error =
			err instanceof DOMException
				? err
				: new DOMException(
						err instanceof Error ? err.message : String(err),
						"OperationError",
					);
		// An interrupted packet stream or partial decoder pair cannot resume.
		// Dispose before notifying the owner: this invalidates late callbacks,
		// releases both tracks and unblocks waiters even without an owner hook.
		this.dispose();
		this.onFatalDecoderError?.(error);
	}

	private async createDecoder(trackIndex: 0 | 1): Promise<CodecVideoDecoder> {
		const baseConfig = trackIndex === 0 ? this.config0 : this.config1;
		if (baseConfig === null) {
			throw new Error(
				`[PairedProducer] createDecoder(${trackIndex}) with null config`,
			);
		}
		// GPU-less sessions (RDP, disabled hardware acceleration, headless)
		// reject `prefer-hardware` in isConfigSupported while software decode
		// stays available. Probe the acceleration chain and keep the first
		// supported config instead of hard-failing the pipeline — probe-then-
		// select per the portable-baseline rules, software remains fallback.
		const decoderGeneration = this.decoderGeneration;
		const config = await resolveDecoderConfig(baseConfig, trackIndex);
		if (this.disposed || decoderGeneration !== this.decoderGeneration) {
			throw new DOMException("Decoder setup was cancelled", "AbortError");
		}
		const decoder = createVideoDecoder(config, {
			output: (frame: VideoFrame) => {
				if (decoderGeneration !== this.decoderGeneration) {
					trackClose(frame);
					frame.close();
					return;
				}
				if (trackIndex === 0) this.onFrame0Decoded(frame);
				else this.onFrame1Decoded(frame);
			},
			error: (err: DOMException) => {
				if (decoderGeneration !== this.decoderGeneration) return;
				console.error(`[PairedProducer] decoder${trackIndex} error:`, err);
				if (!this.disposed && !this.abort) {
					this.failDecoder(err);
				}
			},
		});
		try {
			decoder.configure(config);
		} catch (err) {
			// configure() can throw before this decoder is installed on either
			// track. It still owns resources and must be closed on this path.
			if (decoder.state !== "closed") decoder.close();
			throw err;
		}
		return decoder;
	}

	private async flushDecodersAtEos(): Promise<void> {
		const decoders = [this.decoder0, this.decoder1].filter(
			(decoder): decoder is CodecVideoDecoder =>
				decoder !== null && decoder.state === "configured",
		);
		await Promise.all(decoders.map((decoder) => decoder.flush()));
	}

	private onFrame0Decoded(frame: VideoFrame): void {
		if (this.disposed) {
			trackClose(frame);
			frame.close();
			return;
		}
		const ownedFrame = this.retainDecodedFrame(frame);
		decodingSampler.tick();
		this.pending0 = Math.max(0, this.pending0 - 1);
		trackFrame(ownedFrame);
		const idx = this.demuxer.indexForTimestampUs(ownedFrame.timestamp ?? 0);
		this.freshInitKeyframeIndex = null;
		this.lastDecodedIndex0 = Math.max(this.lastDecodedIndex0, idx);
		this.lastDecodedIndex = Math.max(this.lastDecodedIndex, idx);
		if (this.decoder1 === null) {
			this.commitPair(idx, ownedFrame, null);
			this.kickFeed();
			this.finishEosIfDrained();
			return;
		}
		this.putIntoStaging(idx, 0, ownedFrame);
		this.finishEosIfDrained();
		this.kickFeed();
	}

	private onFrame1Decoded(frame: VideoFrame): void {
		if (this.disposed) {
			trackClose(frame);
			frame.close();
			return;
		}
		const ownedFrame = this.retainDecodedFrame(frame);
		this.pending1 = Math.max(0, this.pending1 - 1);
		trackFrame(ownedFrame);
		const idx = this.demuxer.indexForTimestampUs(ownedFrame.timestamp ?? 0);
		this.freshInitKeyframeIndex = null;
		this.lastDecodedIndex1 = Math.max(this.lastDecodedIndex1, idx);
		this.lastDecodedIndex = Math.max(this.lastDecodedIndex, idx);
		this.putIntoStaging(idx, 1, ownedFrame);
		this.finishEosIfDrained();
		this.kickFeed();
	}

	private retainDecodedFrame(frame: VideoFrame): VideoFrame {
		if (!this.cloneOutputFrames) return frame;
		try {
			const clone = frame.clone();
			frame.close();
			return clone;
		} catch {
			return frame;
		}
	}

	private finishEosIfDrained(): void {
		if (
			!this.eos ||
			this.eosFlushPromise !== null ||
			this.pending0 > 0 ||
			this.pending1 > 0
		)
			return;
		this.flushStaging();
		const resolve = this.seekResolve;
		if (resolve !== null) {
			this.seekResolve = null;
			this.seekAwaitIndex = null;
			resolve();
		}
	}

	/**
	 * D9 self-heal: when a decoded frame drops the pending count the outer
	 * runFeed may have exited on the backpressure gate. Re-arm it so decode
	 * keeps advancing toward `seekAwaitIndex` (or refills the FIFO under
	 * playback pacing) instead of stalling for a `pump()` from the render loop.
	 */
	private kickFeed(): void {
		if (this.disposed || this.abort || this.eos) return;
		if (this.feedLoop !== null) return;
		if (this.decoder0 === null || this.iterator0 === null) return;
		if (this.decoder0.state !== "configured") return;
		if (this.decoder1 !== null && this.decoder1.state !== "configured") return;
		const cap = this.seekAwaitIndex !== null ? this.fifoCap : this.targetDepth;
		if (
			this.fifo.length + Math.max(this.pending0, this.pending1) >= cap ||
			Math.max(this.pending0, this.pending1) >= this.maxInflightDecodes
		) {
			return;
		}
		this.feedLoop = this.runFeed().finally(() => {
			this.feedLoop = null;
		});
	}

	private advancePairedProgress(pairedIdx?: number): void {
		const synced =
			this.decoder1 === null
				? this.lastDecodedIndex0
				: Math.min(this.lastDecodedIndex0, this.lastDecodedIndex1);
		if (synced >= 0) {
			this.lastPairedIndex = Math.max(this.lastPairedIndex, synced);
		}
		if (pairedIdx !== undefined) {
			this.lastPairedIndex = Math.max(this.lastPairedIndex, pairedIdx);
		}
	}

	private putIntoStaging(idx: number, side: 0 | 1, frame: VideoFrame): void {
		if (this.seekAwaitIndex !== null && idx < this.seekAwaitIndex) {
			const stale = this.staging.get(idx);
			if (stale !== undefined) {
				this.closePair(stale.frame0, stale.frame1);
				this.staging.delete(idx);
			}
			this.closePair(frame, null);
			this.advancePairedProgress();
			return;
		}
		const existing = this.staging.get(idx);
		const slot: StagingSlot = existing ?? {};
		if (side === 0) slot.frame0 = frame;
		else slot.frame1 = frame;

		if (slot.frame0 !== undefined && slot.frame1 !== undefined) {
			this.staging.delete(idx);
			this.commitPair(idx, slot.frame0, slot.frame1);
			return;
		}
		this.staging.set(idx, slot);
		// §3.7.1 STAGING_CAP: evict oldest unpaired entries.
		while (this.staging.size > this.stagingCap) {
			const oldestIter = this.staging.keys().next();
			if (oldestIter.done === true) break;
			const oldest = oldestIter.value;
			const stale = this.staging.get(oldest);
			if (stale !== undefined) this.closePair(stale.frame0, stale.frame1);
			this.staging.delete(oldest);
		}
	}

	private commitPair(
		idx: number,
		frame0: VideoFrame,
		frame1: VideoFrame | null,
	): void {
		this.advancePairedProgress(idx);
		// Seek drain: eagerly remove pre-target reference frames so the FIFO
		// stays lean. Without this, reference frames fill the FIFO to fifoCap,
		// the backpressure gate (fifo + pending >= cap) blocks runFeed/kickFeed,
		// and the seek target never arrives → 8s SEEK_TIMEOUT.
		if (this.seekAwaitIndex !== null) {
			while (
				this.fifo.length > 0 &&
				this.fifo[0].sampleIndex < this.seekAwaitIndex
			) {
				const old = this.fifo.dequeue();
				if (old !== undefined) this.closePair(old.frame0, old.frame1);
			}
		}
		const { accepted, evicted } = this.fifo.enqueueBounded(
			{
				frame0,
				frame1,
				sampleIndex: idx,
				timestampUs: frame0.timestamp ?? 0,
				durationUs: frame0.duration ?? 0,
			},
			this.fifoCap,
			"drop-oldest",
		);
		for (const old of evicted) {
			this.closePair(old.frame0, old.frame1);
			this.evictCount++;
		}
		if (!accepted) {
			this.closePair(frame0, frame1);
			return;
		}
		const wasEmpty = this.fifo.length === 1;
		if (wasEmpty) this.stallCount++;
		this.lastPushWallTime = performance.now();

		if (wasEmpty && this.onFrameAvailable !== undefined) {
			this.onFrameAvailable();
		}
		// D1 fix: commitPair always resolves the promise so any awaiter
		// unblocks the moment a frame lands.
		this.clearFirstFrame(true);
		if (this.seekAwaitIndex !== null && idx >= this.seekAwaitIndex) {
			const r = this.seekResolve;
			if (r !== null) {
				this.seekResolve = null;
				this.seekAwaitIndex = null;
				r();
			}
		}
	}

	// ── Small utilities ──────────────────────────────────────────────────

	private closePair(
		frame0: VideoFrame | null | undefined,
		frame1: VideoFrame | null | undefined,
	): void {
		if (frame0 !== null && frame0 !== undefined) {
			trackClose(frame0);
			try {
				frame0.close();
			} catch {
				/* ignore if already closed */
			}
		}
		if (frame1 !== null && frame1 !== undefined) {
			trackClose(frame1);
			try {
				frame1.close();
			} catch {
				/* ignore if already closed */
			}
		}
	}

	private clearFirstFrame(resolve: boolean): void {
		const r = this.firstFrameResolve;
		this.firstFrameResolve = null;
		this.firstFrameReady = null;
		if (resolve && r !== null) r();
	}

	private flushStaging(): void {
		for (const slot of this.staging.values()) {
			this.closePair(slot.frame0, slot.frame1);
		}
		this.staging.clear();
	}

	private flushFifoAndStaging(): void {
		for (const entry of this.fifo.clear())
			this.closePair(entry.frame0, entry.frame1);
		this.flushStaging();
	}

	private dropStagingBelow(targetIndex: number): void {
		const stale: number[] = [];
		for (const idx of this.staging.keys()) {
			if (idx < targetIndex) stale.push(idx);
		}
		for (const idx of stale) {
			const slot = this.staging.get(idx);
			if (slot !== undefined) this.closePair(slot.frame0, slot.frame1);
			this.staging.delete(idx);
		}
	}
}

// ── Module helpers ──────────────────────────────────────────────────────

/**
 * Zero-copy view of a `PairFifoEntry` as the compositor-facing output. The
 * caller does NOT own either frame — the PairedProducer holds them as part of
 * the held pair or FIFO. Kept out of the class to avoid `this` capture cost
 * on hot paths.
 */
function entryToOutput(entry: PairFifoEntry): PairedFrameOutput {
	return {
		frame0: entry.frame0,
		frame1: entry.frame1,
		timestamp: entry.timestampUs / 1_000_000,
		duration: entry.durationUs / 1_000_000,
		sampleIndex: entry.sampleIndex,
	};
}
