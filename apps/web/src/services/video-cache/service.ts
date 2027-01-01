import { Input, ALL_FORMATS, InputVideoTrack } from "mediabunny";
import type {
	CodecExportVideoCacheRequest,
	CodecExportVideoCacheSession,
	DecodedFrame,
	ExactFrameReader,
	MediaSource,
} from "@rimecut/api";
import { CodecResourceScope } from "@rimecut/api";
import {
	occurrenceOfSourceInstanceKey,
	sourceOwnerOfInstanceKey,
} from "@rimecut/api/plugin";

import {
	initNativePipeline,
	initPipeline,
	type Pipeline,
} from "./init-pipeline";
import {
	type PairedFrameOutput,
	type PairedProducerSnapshot,
	SCRUB_DEPTH,
	selectPairedVideoFrame,
} from "./paired-producer";
import type { NativeProducer } from "./native-producer";
import {
	hasNativeVideoInvoke,
	setActiveNativeVideoPluginId,
} from "./native-producer";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { syncProducerPlaybackState } from "./playback-state";
import {
	recordPreviewFrameRequest,
	snapshotPreviewFrameDiagnostics,
	type PreviewDecodeDiagnostic,
	type PreviewFrameDiagnostic,
} from "./preview-diagnostics";
import {
	assignVideoCacheDecodeBackend,
	decodeBackendForCodecProvider,
	resolveNativePluginIdForCodecProvider,
	shouldRebuildPipelines,
	videoCacheDecodeBackend,
	videoCacheNativePluginId,
} from "./decode-backend";
export {
	decodeBackendForCodecProvider,
	registerCodecProviderPluginId,
	resolveNativePluginIdForCodecProvider,
	videoCacheNativePluginId,
} from "./decode-backend";

/**
 * Apply a codec selection. A change between two known backends invalidates the
 * pipelines built for the old one: they keep their decoder and would silently
 * ignore the new selection until the media is re-opened. The first projection
 * after boot (`null → web|native`) must not drop pipelines the warming session
 * is already using.
 */
export function setVideoCacheDecodeBackend(
	preference: "web" | "native" | null,
	nativePluginId?: string | null,
): void {
	const previous = videoCacheDecodeBackend();
	const previousPluginId =
		previous === "native" ? videoCacheNativePluginId() : null;
	if (!assignVideoCacheDecodeBackend(preference, nativePluginId)) return;
	const nextPluginId =
		preference === "native" ? videoCacheNativePluginId() : null;
	if (nextPluginId) {
		setActiveNativeVideoPluginId(nextPluginId);
	}
	if (
		!shouldRebuildPipelines(
			previous,
			preference,
			previousPluginId,
			nextPluginId,
		)
	) {
		return;
	}
	videoCache.clearAll();
}

export function syncVideoCacheDecodeProvider(
	providerId: string | null | undefined,
): void {
	setVideoCacheDecodeBackend(
		decodeBackendForCodecProvider(providerId),
		resolveNativePluginIdForCodecProvider(providerId),
	);
}

// Seed mediabunny's decoder-config probe with `prefer-hardware`, but degrade
// through no-preference/prefer-software when the GPU-less session rejects
// hardware decode — the same chain PairedProducer.createDecoder applies for
// the preview pipeline (GPU-less RDP/headless sessions still need software).
const origGetDecoderConfig = InputVideoTrack.prototype.getDecoderConfig;
InputVideoTrack.prototype.getDecoderConfig = async function (
	this: InputVideoTrack,
) {
	const config = await origGetDecoderConfig.call(this);
	if (!config || config.hardwareAcceleration) return config;
	const chain: NonNullable<VideoDecoderConfig["hardwareAcceleration"]>[] = [
		"prefer-hardware",
		"no-preference",
		"prefer-software",
	];
	for (const mode of chain) {
		const candidate: VideoDecoderConfig = {
			...config,
			hardwareAcceleration: mode,
		};
		try {
			const support = await VideoDecoder.isConfigSupported(candidate);
			if (support.supported) {
				if (mode !== "prefer-hardware") {
					console.warn(
						`[video-cache] decoder config degraded prefer-hardware -> ${mode} ` +
							`for ${config.codec}`,
					);
				}
				return candidate;
			}
		} catch {
			// treat as unsupported, continue chain
		}
	}
	// Nothing supported with any explicit mode; return the config unchanged
	// so downstream surfaces the codec-specific failure.
	return config;
};

/** WebCodecs frame held by the web decoder. */
export type WrappedVideoFrame = Extract<
	DecodedFrame,
	{ readonly kind: "video-frame" }
> & {
	readonly duration: number;
	readonly pairedRear?: SyncedRearFrame | null;
};

/** Rear-track frame for dual-track panorama stitching. */
export type SyncedRearFrame = Extract<
	DecodedFrame,
	{ readonly kind: "video-frame" }
>;

/**
 * External data source that drives the pipeline lifecycle. Injected once by
 * `EditorCore` via `attach()`. Represents "which videos are currently on the
 * timeline" and nothing else — mediaAssets that are imported but unused stay
 * out of `getTimelineVideos()` and never get a pipeline.
 *
 * Each entry represents a distinct timeline clip occurrence. The
 * `instanceKey` is the qualified occurrence id owned by the Rust scene-frame
 * inventory (`main/<track>/<element>`, nested template occurrences prefixed by
 * their parent); two clips referencing the same `mediaId` with different
 * `instanceKey` values own independent decoder sessions
 * (Premiere/Resolve-style).
 */
export interface VideoCacheSource {
	/** Video clip instances currently placed on the active scene's timeline. */
	getTimelineVideos(): Array<{
		mediaId: string;
		source: MediaSource;
		instanceKey?: string;
	}>;
	getWebSdrColorSpace?(mediaId: string): VideoColorSpaceInit | undefined;
	/** Notify when the set (or source identity) may have changed. */
	subscribe(cb: () => void): () => void;
}

export interface NativePreviewClock {
	readonly heldSeconds: number;
	readonly readySeconds: number;
	readonly sourceEnded: boolean;
}

/** Per-scrubSeek duration stats surfaced through telemetry. */
export interface SeekDurationStats {
	count: number;
	min: number;
	max: number;
	avg: number;
	p50: number;
	p95: number;
	p99: number;
}

export interface VideoCacheStats {
	totalPipelines: number;
	dualTrack: number;
	seekInFlight: number;
	pendingSeek: number;
	scrubbing: boolean;
	playbackActive: boolean;
	decodeBackendEpoch: number;
	sessionGenerations: Record<string, number>;
	seekDurationsMs: SeekDurationStats;
	pipelines: Record<string, PairedProducerSnapshot>;
}

/**
 * Pipeline key = `${mediaId}::${instanceKey}` when instanceKey is given,
 * otherwise the bare mediaId. Legacy call sites (anywhere `instanceKey` is
 * undefined) share one "default" pipeline per mediaId, preserving pre-
 * refactor behavior. All internal maps are keyed by this string.
 */
function pipelineKeyOf(mediaId: string, instanceKey?: string): string {
	return instanceKey ? `${mediaId}::${instanceKey}` : mediaId;
}

/**
 * Extract mediaId from a pipelineKey. For `${mediaId}::${instanceKey}` the
 * prefix is mediaId; for a bare mediaId the whole key is mediaId.
 */
function mediaIdOfKey(key: string): string {
	const sep = key.indexOf("::");
	return sep >= 0 ? key.slice(0, sep) : key;
}

/**
 * VideoCache: the sole owner of PairedProducer pipelines.
 *
 * Lifecycle rule: a pipeline exists iff its (mediaId, instanceKey) pair is
 * on the active scene's timeline. Each timeline clip instance owns its own
 * decoder session, so source time is strictly monotonic per pipeline and
 * cross-clip backward jumps cannot happen.
 *
 * Legacy call sites that omit `instanceKey` share a single "default"
 * pipeline per mediaId (key equals the bare mediaId). This preserves old
 * behavior for paths that haven't yet been updated.
 *
 * When a clip instance drops off the timeline we dispose only that
 * pipeline, not every pipeline for the same mediaId. There is no
 * "warm up" — pipelines are built lazily on first frame access.
 *
 * There is no CanvasSink fallback. Frames are GPU-backed VideoFrame objects;
 * playback is strictly sequential (no seek), and the only seek path is
 * scrubSeek() driven by timeline scrubbing or paused frame alignment.
 */
export class VideoCache {
	constructor(
		private readonly frameOutput: "preview" | "source" = "preview",
		private readonly sourceVideoTrack?: 0 | 1,
	) {}

	private pipelines = new Map<string, Pipeline>();
	private inputs = new Map<string, Input>();
	private initPromises = new Map<string, Promise<void>>();
	private failed = new Set<string>();
	private listeners = new Set<() => void>();

	/** Monotonic identity for every pipeline session (keyed by pipelineKey). */
	private readonly sessionGenerations = new Map<string, number>();
	private readonly sessionSources = new Map<string, number>();
	private readonly sourceTokens = new WeakMap<object, number>();
	private nextSourceToken = 1;
	private decodeBackendEpoch = 0;
	private cloneOutputFrames = false;
	private explicitSeek = false;
	private readonly instanceRearFrames = new Map<
		string,
		{ generation: number; rear: SyncedRearFrame }
	>();
	private static readonly PAUSED_PREVIEW_DECODE_MS = 400;
	private pausedPreviewDecode?: {
		key: string;
		timer: ReturnType<typeof setTimeout>;
	};
	/**
	 * True during playback. Drives the seek policy:
	 * - playing  → strictly sequential, decoder-paced, NEVER seek.
	 * - paused/scrub → align the buffer to the requested source time via
	 *   scrubSeek.
	 */
	private playbackActive = false;

	/** True while the user is actively dragging the timeline scrubber. */
	private scrubbing = false;

	/** Pipeline keys with an in-flight scheduleSeek, and the latest target. */
	private seekInFlight = new Set<string>();
	private pendingSeekTime = new Map<string, number>();
	private seekTokens = new Map<string, number>();

	/** Pipeline keys currently on the timeline (set by `attach`). */
	private timelineKeys = new Set<string>();
	/** Per-key MediaSource reference for change detection. */
	private timelineSources = new Map<string, MediaSource>();
	/** Reference-counted pins keep programmatically warmed pipelines alive while timeline membership propagates. */
	private pinnedKeys = new Map<string, number>();
	private keyForAccess(mediaId: string, instanceKey?: string): string {
		const exact = pipelineKeyOf(mediaId, instanceKey);
		if (this.isKnown(exact)) return exact;
		// Worker/export sources currently expose asset-level membership rather
		// than scene element ids. Reuse that explicitly owned asset pipeline;
		// do not create an unowned mediaId::instanceKey pipeline.
		if (instanceKey !== undefined && this.isKnown(mediaId)) {
			return mediaId;
		}
		return exact;
	}
	private sourceUnsub: (() => void) | null = null;
	private sourceReconcile: (() => void) | null = null;
	private source: VideoCacheSource | null = null;

	// ── Telemetry — ring buffer of last N scrubSeek durations (ms) ──
	private seekDurationsMs: number[] = [];
	private static readonly SEEK_RING_CAP = 100;

	// ── Public subscription ─────────────────────────────────────

	setCanvas2dPreviewActive(active: boolean): void {
		if (this.cloneOutputFrames === active) return;
		this.cloneOutputFrames = active;
		for (const key of [...this.pipelines.keys()]) {
			this.clearPipeline(key);
		}
		this.notify();
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}

	setDecodeBackendEpoch(epoch: number): void {
		if (!Number.isFinite(epoch) || epoch === this.decodeBackendEpoch) return;
		this.decodeBackendEpoch = epoch;
		const keys = new Set([
			...this.pipelines.keys(),
			...this.initPromises.keys(),
		]);
		for (const key of keys) this.clearPipeline(key);
	}

	/** Cancel every staged decode before publishing a discontinuous seek. */
	cancelPendingSeeks(): void {
		for (const [key, pipeline] of this.pipelines) {
			this.nextSessionGeneration(key);
			pipeline.producer.cancelPendingDecode();
			this.seekTokens.set(key, (this.seekTokens.get(key) ?? 0) + 1);
		}
		this.pendingSeekTime.clear();
		this.seekInFlight.clear();
	}

	private nextSessionGeneration(key: string): number {
		const generation = (this.sessionGenerations.get(key) ?? 0) + 1;
		this.sessionGenerations.set(key, generation);
		return generation;
	}

	private sourceToken(source: MediaSource): number {
		const objectSource = source as unknown as object;
		const existing = this.sourceTokens.get(objectSource);
		if (existing !== undefined) return existing;
		const token = this.nextSourceToken++;
		this.sourceTokens.set(objectSource, token);
		return token;
	}

	private isCurrentSession(
		key: string,
		generation: number,
		sourceToken?: number,
	): boolean {
		return (
			this.decodeBackendEpoch >= 0 &&
			(this.sessionGenerations.get(key) ?? 0) === generation &&
			(sourceToken === undefined ||
				this.sessionSources.get(key) === sourceToken)
		);
	}

	// ── Lifecycle wiring (called once by EditorCore) ────────────

	/**
	 * Bind the cache to the timeline data source. On each source notification
	 * we recompute `timelineKeys` and dispose pipelines that dropped off. New
	 * keys are picked up lazily by the next frame access — no eager warm-up,
	 * no proactive decode of imported-but-unused assets.
	 */
	attach(source: VideoCacheSource): void {
		this.sourceUnsub?.();
		this.source = source;
		this.sourceReconcile = null;
		const reconcile = () => {
			const targets = source.getTimelineVideos();
			const nextKeys = new Set(
				targets.map((t) => pipelineKeyOf(t.mediaId, t.instanceKey)),
			);
			// Guard: empty set while pipelines exist or are being built is a
			// transient loading state (media cleared before scenes init). Skip
			// — the next notify with the real set will reconcile correctly.
			if (
				nextKeys.size === 0 &&
				(this.pipelines.size > 0 || this.initPromises.size > 0)
			)
				return;
			this.timelineKeys = nextKeys;
			this.timelineSources.clear();
			for (const target of targets) {
				const key = pipelineKeyOf(target.mediaId, target.instanceKey);
				this.timelineSources.set(key, target.source);
			}
			for (const key of [...this.pipelines.keys()]) {
				const target = targets.find(
					(entry) => pipelineKeyOf(entry.mediaId, entry.instanceKey) === key,
				);
				if (
					!this.isKnown(key) ||
					(target !== undefined &&
						this.sessionSources.get(key) !== this.sourceToken(target.source))
				) {
					this.clearPipeline(key);
				}
			}
			for (const key of [...this.initPromises.keys()]) {
				const target = targets.find(
					(entry) => pipelineKeyOf(entry.mediaId, entry.instanceKey) === key,
				);
				if (
					!this.isKnown(key) ||
					(target !== undefined &&
						this.sessionSources.get(key) !== this.sourceToken(target.source))
				) {
					this.clearPipeline(key);
				}
			}
		};
		this.sourceReconcile = reconcile;
		this.sourceUnsub = source.subscribe(reconcile);
		reconcile();
	}
	private keyForFrameAccess(mediaId: string, instanceKey?: string): string {
		const exact = pipelineKeyOf(mediaId, instanceKey);
		if (!this.isKnown(exact)) this.sourceReconcile?.();
		return this.keyForAccess(mediaId, instanceKey);
	}

	private isKnown(key: string): boolean {
		if (this.timelineKeys.has(key) || this.pinnedKeys.has(key)) return true;
		// A surface-owned decode session is keyed by
		// `${mediaId}::${owner}|${occurrence}` (see `sourceInstanceKey`). The
		// timeline owns it through the occurrence it decodes: a capture surface
		// alive for the clip's lifetime keeps its session, and the session dies
		// with the clip exactly like the occurrence pipeline.
		const separator = key.indexOf("::");
		if (separator < 0) return false;
		const scoped = key.slice(separator + 2);
		const occurrence = occurrenceOfSourceInstanceKey(scoped);
		if (occurrence === scoped) return false;
		return this.isKnown(pipelineKeyOf(key.slice(0, separator), occurrence));
	}

	// ── Playback signals from PlaybackManager ────────────────────

	setPlaybackActive(active: boolean): void {
		if (this.playbackActive === active) return;
		this.playbackActive = active;
		if (active) this.takePausedPreviewDecode();
		for (const [key, pipeline] of this.pipelines) {
			syncProducerPlaybackState({
				producer: pipeline.producer,
				playbackActive: active,
			});
			if (
				active &&
				this.timelineKeys.has(key) &&
				!this.seekInFlight.has(key) &&
				"resumeReleasedPlayback" in pipeline.producer
			) {
				const resuming = pipeline.producer.resumeReleasedPlayback();
				if (resuming !== null) {
					const generation = this.sessionGenerations.get(key) ?? 0;
					void resuming.finally(() => {
						if (this.isCurrentSession(key, generation)) this.notify();
					});
				}
			}
		}
		if (!active) this.releasePausedBuffers();
	}

	setScrubbing(active: boolean): void {
		this.scrubbing = active;
		if (!active) this.releasePausedBuffers();
	}

	setExplicitSeek(active: boolean): void {
		this.explicitSeek = active;
	}

	private takePausedPreviewDecode(): string | undefined {
		const retained = this.pausedPreviewDecode;
		if (!retained) return undefined;
		this.pausedPreviewDecode = undefined;
		clearTimeout(retained.timer);
		return retained.key;
	}

	private retainPausedPreviewDecode(key: string): void {
		const previousKey = this.takePausedPreviewDecode();
		// Keep just the most recently sought dual-track preview warm. An
		// immediate Play can then continue both streams from the target pair.
		this.pausedPreviewDecode = {
			key,
			timer: setTimeout(() => {
				this.pausedPreviewDecode = undefined;
				this.releasePausedBuffers(key);
			}, VideoCache.PAUSED_PREVIEW_DECODE_MS),
		};
		if (previousKey !== undefined && previousKey !== key)
			this.releasePausedBuffers(previousKey);
	}

	private releasePausedBuffers(onlyKey?: string): void {
		if (this.playbackActive || this.scrubbing) return;
		for (const [key, pipeline] of this.pipelines) {
			if (
				(onlyKey !== undefined && key !== onlyKey) ||
				!this.timelineKeys.has(key) ||
				this.pausedPreviewDecode?.key === key ||
				this.seekInFlight.has(key)
			)
				continue;
			if ("releaseBuffers" in pipeline.producer) {
				pipeline.producer.releaseBuffers();
			}
		}
	}

	/** True while a paused seek is still resolving its requested frame. */
	hasPendingSeek(): boolean {
		return this.seekInFlight.size > 0 || this.pendingSeekTime.size > 0;
	}

	// ── Frame access ────────────────────────────────────────────

	private getFrameAtSync({
		mediaId,
		source,
		time,
		instanceKey,
	}: {
		mediaId: string;
		source: MediaSource;
		time: number;
		instanceKey?: string;
	}): WrappedVideoFrame | null {
		const key = this.keyForFrameAccess(mediaId, instanceKey);
		// Only ever decode videos the timeline is asking for. This rejects
		// stale render trees or async paths that reference a removed clip.
		if (!this.isKnown(key)) return null;

		const sourceToken = this.sourceToken(source);
		const pipeline = this.pipelines.get(key);
		if (pipeline && this.sessionSources.get(key) !== sourceToken) {
			this.clearPipeline(key);
			void this.ensurePipeline({
				mediaId,
				instanceKey: key === mediaId ? undefined : instanceKey,
				source,
				initialTime: time,
			});
			return null;
		}
		if (!pipeline) {
			void this.ensurePipeline({
				mediaId,
				instanceKey: key === mediaId ? undefined : instanceKey,
				source,
				initialTime: time,
			});
			return null;
		}
		const producer = pipeline.producer;

		let frame: WrappedVideoFrame | null = null;
		if (!this.playbackActive) {
			// Paused / scrubbing three-tier strategy:
			//   1. Held frame covers requested time → return instantly.
			//   2. Target in FIFO → drain + advance synchronously (<1ms).
			//   3. Target not buffered → async scrubSeek (150-3000ms for 4K HEVC).
			if (producer.frameCoversTime(time)) {
				const held = producer.peekCurrent();
				frame = held !== null ? wrapOutput(held) : null;
			} else if (producer.advanceTo(time)) {
				producer.pump(this.scrubbing ? SCRUB_DEPTH : undefined);
				const held = producer.peekCurrent();
				frame = held !== null ? wrapOutput(held) : null;
			} else {
				this.scheduleSeek(key, time);
				const held = producer.peekCurrent();
				frame = held !== null ? wrapOutput(held) : null;
			}
		} else {
			// Playing: strictly sequential, decoder-paced.
			// Per-instance pipelines keep source time monotonic WITHIN one
			// playback pass, but a seek back (second playthrough, scrub while
			// playing) re-opens an earlier window: the pipeline still holds the
			// previous pass's tail frames and its decode stream cannot serve
			// the earlier time. Detect that jump and re-anchor asynchronously —
			// pullAtTime would otherwise serve stale tail frames forever
			// (the 9/26 backward-gate removal left no other guard).
			if (producer.needsReanchor(time)) {
				this.scheduleSeek(key, time);
				const held = producer.peekCurrent();
				frame = held !== null ? wrapOutput(held) : null;
			} else {
				producer.pump();
				const pulled = producer.pullAtTime(time);
				frame = pulled !== null ? wrapOutput(pulled) : null;
			}
		}

		if (frame && instanceKey && frame.pairedRear) {
			this.instanceRearFrames.set(instanceKey, {
				generation: this.sessionGenerations.get(key) ?? 0,
				rear: frame.pairedRear,
			});
		}
		recordPreviewFrameRequest({
			mediaId,
			pipelineKey: key,
			requestedSourceSeconds: time,
			requestedSourceFrame: Math.floor(time * pipeline.frameRate),
			actualSourceSeconds: frame?.timestamp ?? null,
			actualSourceFrame:
				frame === null
					? null
					: (frame.sampleIndex ??
						Math.floor(frame.timestamp * pipeline.frameRate)),
			accessPath: "sync",
			playing: this.playbackActive,
			scrubbing: this.scrubbing,
			explicitSeek: this.explicitSeek,
		});
		return frame;
	}

	getPreviewFrameDiagnostics(): readonly PreviewFrameDiagnostic[] {
		return snapshotPreviewFrameDiagnostics();
	}

	getNextPreviewPair(
		mediaId: string,
		instanceKey: string,
		frontPtsUs: number,
	): { front: VideoFrame; rear: VideoFrame } | undefined {
		if (!this.playbackActive || this.scrubbing || this.explicitSeek) return;
		const producer = this.pipelines.get(
			this.keyForAccess(mediaId, instanceKey),
		)?.producer;
		const pair =
			producer && "peekNextPair" in producer
				? producer.peekNextPair(frontPtsUs)
				: null;
		if (pair?.frame1) return { front: pair.frame0, rear: pair.frame1 };
	}

	getCurrentFrame(
		mediaId: string,
		instanceKey?: string,
	): WrappedVideoFrame | null {
		const key = this.keyForAccess(mediaId, instanceKey);
		const pipeline = this.pipelines.get(key);
		const timelineSource = this.timelineSources.get(key);
		if (
			pipeline &&
			timelineSource !== undefined &&
			this.sessionSources.get(key) !== this.sourceToken(timelineSource)
		) {
			this.clearPipeline(key);
			return null;
		}
		const held = pipeline?.producer.peekCurrent();
		return held ? wrapOutput(held) : null;
	}

	/** Own a full-resolution, CPU-readable source decoder independently of the preview backend. */
	static createExportSession(
		options: {
			getWebSdrColorSpace?: (
				mediaId: string,
			) => VideoColorSpaceInit | undefined;
		} = {},
	): CodecExportVideoCacheSession & Pick<VideoCache, "getDualFrameAtSync"> {
		const cache = new VideoCache("source");
		cache.attach({
			getTimelineVideos: () => [],
			subscribe: () => () => {},
			getWebSdrColorSpace: options.getWebSdrColorSpace,
		});
		const sessions = new CodecResourceScope<string>();
		const pending = new Map<string, Set<Promise<WrappedVideoFrame | null>>>();
		const retiring = new Set<string>();
		const blockedOwners = new Set<string>();
		let disposed = false;
		let disposal: Promise<void> | null = null;
		const ownerOfKey = (key: string) => {
			const separator = key.indexOf("::");
			return separator < 0
				? null
				: sourceOwnerOfInstanceKey(key.slice(separator + 2));
		};
		const retire = async (key: string) => {
			retiring.add(key);
			cache.nextSessionGeneration(key);
			const pipeline = cache.pipelines.get(key);
			pipeline?.producer.cancelPendingDecode();
			const drain = pipeline?.producer.release();
			try {
				await Promise.allSettled([
					...(pending.get(key) ?? []),
					...(cache.initPromises.has(key) ? [cache.initPromises.get(key)] : []),
				]);
				await drain;
				cache.clearPipeline(key);
				cache.pinnedKeys.delete(key);
			} finally {
				retiring.delete(key);
			}
		};
		const read = (
			request: CodecExportVideoCacheRequest,
		): Promise<WrappedVideoFrame | null> => {
			const key = pipelineKeyOf(request.mediaId, request.instanceKey);
			const owner = ownerOfKey(key);
			if (
				disposed ||
				retiring.has(key) ||
				(owner !== null && blockedOwners.has(owner))
			)
				return Promise.resolve(null);
			cache.pinnedKeys.set(key, 1);
			sessions.use(key, () => retire(key));
			const operation = cache
				.getExactFrameAt(request)
				.then((frame) =>
					disposed ||
					retiring.has(key) ||
					(owner !== null && blockedOwners.has(owner))
						? null
						: frame,
				);
			let bucket = pending.get(key);
			if (!bucket) {
				bucket = new Set();
				pending.set(key, bucket);
			}
			bucket.add(operation);
			return operation.finally(() => {
				bucket.delete(operation);
				if (bucket.size === 0 && pending.get(key) === bucket)
					pending.delete(key);
			});
		};
		return {
			getFrameAt: read,
			getExactFrameAt: read,
			getDualFrameAtSync: (request) =>
				disposed ? null : cache.getDualFrameAtSync(request),
			hasSecondaryTrack: (mediaId, instanceKey) =>
				cache.hasSecondaryTrack(mediaId, instanceKey),
			beginFrame: () => sessions.beginFrame(),
			retireUnusedAfterFrame: () => sessions.retireUnused(),
			async releaseSourceOwner(owner) {
				if (!owner) return;
				blockedOwners.add(owner);
				try {
					await sessions.releaseMatching((key) => ownerOfKey(key) === owner);
				} finally {
					blockedOwners.delete(owner);
				}
			},
			async dispose() {
				disposed = true;
				if (disposal) return disposal;
				const operation = sessions.dispose();
				disposal = operation;
				try {
					await operation;
					cache.clearAll();
				} finally {
					if (disposal === operation) disposal = null;
				}
			},
		};
	}

	/** Own a full-resolution, CPU-readable source decoder independently of the preview backend. */
	static openExactFrameReader(
		mediaId: string,
		source: MediaSource,
		sourceVideoTrack?: 0 | 1,
	): ExactFrameReader {
		const cache = new VideoCache("source", sourceVideoTrack);
		cache.pinnedKeys.set(mediaId, 1);
		let closed = false;
		return {
			async read(time, videoTrack) {
				if (closed) throw new Error("Frame reader is closed");
				if (sourceVideoTrack !== undefined && sourceVideoTrack !== videoTrack)
					throw new Error("Requested video track is outside this frame reader");
				return cache.getExactFrameAt({
					mediaId,
					source,
					time,
					videoTrack: sourceVideoTrack === undefined ? videoTrack : 0,
				});
			},
			async close() {
				if (!closed) {
					closed = true;
					cache.clearAll();
				}
			},
		};
	}

	async getExactFrameAt({
		mediaId,
		source,
		time,
		videoTrack = 0,
		instanceKey,
	}: {
		mediaId: string;
		source: MediaSource;
		time: number;
		videoTrack?: 0 | 1;
		instanceKey?: string;
	}): Promise<WrappedVideoFrame | null> {
		const key = this.keyForFrameAccess(mediaId, instanceKey);
		if (!this.isKnown(key)) return null;
		const sourceToken = this.sourceToken(source);
		await this.ensurePipeline({
			mediaId,
			instanceKey: key === mediaId ? undefined : instanceKey,
			source,
			initialTime: time,
		});
		const generation = this.sessionGenerations.get(key) ?? 0;
		if (!this.isCurrentSession(key, generation, sourceToken)) return null;
		const pipeline = this.pipelines.get(key);
		if (!pipeline) return null;
		const resumeFromSeek =
			this.frameOutput === "preview" &&
			!this.playbackActive &&
			!this.scrubbing &&
			this.timelineKeys.has(key) &&
			pipeline.isDualTrack &&
			"releaseBuffers" in pipeline.producer &&
			!pipeline.producer.frameCoversTime(time);
		if (resumeFromSeek && this.pausedPreviewDecode?.key === key)
			this.takePausedPreviewDecode();
		const output = await pipeline.producer.sampleAt(time);
		if (!this.isCurrentSession(key, generation, sourceToken)) return null;
		if (!output) {
			if (resumeFromSeek) this.releasePausedBuffers(key);
			recordPreviewFrameRequest({
				mediaId,
				pipelineKey: key,
				requestedSourceSeconds: time,
				requestedSourceFrame: Math.floor(time * pipeline.frameRate),
				actualSourceSeconds: null,
				actualSourceFrame: null,
				accessPath: "exact",
				playing: this.playbackActive,
				scrubbing: this.scrubbing,
				explicitSeek: this.explicitSeek,
			});
			return null;
		}
		const videoFrame = selectPairedVideoFrame(output, videoTrack);
		const frame = videoFrame ? wrapOutput(output, videoFrame) : null;
		if (frame && resumeFromSeek && !this.playbackActive && !this.scrubbing)
			this.retainPausedPreviewDecode(key);
		if (frame && instanceKey && frame.pairedRear) {
			this.instanceRearFrames.set(instanceKey, {
				generation: this.sessionGenerations.get(key) ?? 0,
				rear: frame.pairedRear,
			});
		}
		recordPreviewFrameRequest({
			mediaId,
			pipelineKey: key,
			requestedSourceSeconds: time,
			requestedSourceFrame: Math.floor(time * pipeline.frameRate),
			actualSourceSeconds: frame?.timestamp ?? null,
			actualSourceFrame:
				frame === null
					? null
					: (frame.sampleIndex ??
						Math.floor(frame.timestamp * pipeline.frameRate)),
			accessPath: "exact",
			playing: this.playbackActive,
			scrubbing: this.scrubbing,
			explicitSeek: this.explicitSeek,
		});
		return frame;
	}

	async getFrameAt({
		mediaId,
		source,
		time,
		instanceKey,
	}: {
		mediaId: string;
		source: MediaSource;
		time: number;
		instanceKey?: string;
	}): Promise<WrappedVideoFrame | null> {
		if (this.explicitSeek) {
			return this.getExactFrameAt({ mediaId, source, time, instanceKey });
		}
		return this.playbackActive
			? this.getFrameAtSync({ mediaId, source, time, instanceKey })
			: this.getExactFrameAt({ mediaId, source, time, instanceKey });
	}

	getDualFrameAtSync({
		mediaId,
		time,
		instanceKey,
	}: {
		mediaId: string;
		time: number;
		instanceKey?: string;
	}): SyncedRearFrame | null {
		const key = this.keyForAccess(mediaId, instanceKey);
		const pipeline = this.pipelines.get(key);
		const timelineSource = this.timelineSources.get(key);
		if (
			pipeline &&
			timelineSource !== undefined &&
			this.sessionSources.get(key) !== this.sourceToken(timelineSource)
		) {
			this.clearPipeline(key);
			return null;
		}
		if (!pipeline || !pipeline.isDualTrack) return null;
		if (instanceKey) {
			const instanceRear = this.instanceRearFrames.get(instanceKey);
			if (
				instanceRear &&
				instanceRear.generation === (this.sessionGenerations.get(key) ?? 0)
			)
				return instanceRear.rear;
			this.instanceRearFrames.delete(instanceKey);
		}

		const paired =
			typeof pipeline.producer.getRearPairAtTime === "function"
				? pipeline.producer.getRearPairAtTime(time)
				: null;
		if (paired?.frame1) {
			return {
				kind: "video-frame",
				source: paired.frame1,
				width: paired.frame1.displayWidth,
				height: paired.frame1.displayHeight,
				timestamp: paired.frame1.timestamp / 1_000_000,
			};
		}
		const rear = pipeline.producer.currentRear;
		if (rear === null) return null;
		const rearSource = rear as unknown as {
			frame1?: VideoFrame;
		};
		const rearFrame = rearSource.frame1;
		if (rearFrame === undefined) return null;
		return {
			kind: "video-frame",
			source: rearFrame,
			width: rearFrame.displayWidth,
			height: rearFrame.displayHeight,
			timestamp: rearFrame.timestamp / 1_000_000,
		};
	}

	hasSecondaryTrack(mediaId: string, instanceKey?: string): boolean {
		return (
			this.pipelines.get(this.keyForAccess(mediaId, instanceKey))
				?.isDualTrack ?? false
		);
	}

	/**
	 * Source-time (seconds) of the frame the pipeline is currently holding.
	 * PlaybackManager uses this as the master clock so the playhead never
	 * advances past what the decoder has actually produced.
	 */
	getHeldFrameSourceSeconds(
		mediaId: string,
		instanceKey?: string,
	): number | null {
		const pipeline = this.pipelines.get(
			this.keyForAccess(mediaId, instanceKey),
		);
		if (!pipeline) return null;
		const producer = pipeline.producer;
		// Return the furthest buffered time so PlaybackManager's decodeLimit
		// reflects how far ahead the decoder has gotten, not just the
		// currently displayed frame. pullAtTime's frameCoversTime gate
		// ensures frames advance one-by-one even when the FIFO is deep.
		const tail = producer.fifoTailTimestamp;
		if (tail !== null) return tail;
		const held = producer.peekCurrent();
		return held !== null ? held.timestamp : null;
	}

	getNativePreviewClock(
		_mediaId: string,
		_instanceKey?: string,
	): NativePreviewClock | null {
		return null;
	}

	/** Source input and decoder output are complete; buffered FIFO frames may remain. */
	isPipelineEos(mediaId: string, instanceKey?: string): boolean {
		const pipeline = this.pipelines.get(
			this.keyForAccess(mediaId, instanceKey),
		);
		return pipeline?.producer.isFeedEos === true;
	}

	// ── Explicit programmatic seek (thumbnails / export prep) ────
	/**
	 * Prewarm the first frame of a source without changing the displayed
	 * clock. Returns false when the pipeline could not be built (unreadable
	 * source, init failure) so callers can retry instead of assuming success.
	 */
	async warmUp({
		mediaId,
		source,
		time = 0,
		instanceKey,
	}: {
		mediaId: string;
		source: MediaSource;
		time?: number;
		instanceKey?: string;
		analysisLuma?: boolean;
	}): Promise<boolean> {
		const key = pipelineKeyOf(mediaId, instanceKey);
		const sourceToken = this.sourceToken(source);
		const pinCount = (this.pinnedKeys.get(key) ?? 0) + 1;
		this.pinnedKeys.set(key, pinCount);
		// Hold the pin briefly BEYOND the warm-up itself: the timeline
		// reconcile runs on notify ticks, and a clip whose scene membership is
		// still propagating is not in timelineKeys yet — the orphan sweep in
		// attach() would clear the just-built pipeline the moment the warm-up
		// pin drops (observed as the same asset initializing two-three times
		// in a row and the prewarm result being thrown away). Delayed release
		// bridges the propagation window; the reconcile itself keeps the key
		// alive once the clip lands.
		let pinReleased = false;
		const releasePin = (): void => {
			if (pinReleased) return;
			pinReleased = true;
			const count = this.pinnedKeys.get(key) ?? 0;
			if (count <= 1) this.pinnedKeys.delete(key);
			else this.pinnedKeys.set(key, count - 1);
		};
		const pinHoldMs = VideoCache.WARMUP_PIN_HOLD_MS;
		let pinTimer: ReturnType<typeof setTimeout> | null = null;
		let resolveHold!: () => void;
		const heldPin = new Promise<void>((resolve) => {
			resolveHold = resolve;
			pinTimer = setTimeout(() => {
				pinTimer = null;
				releasePin();
				resolve();
			}, pinHoldMs);
		});
		this.warmupPinHolds.add(heldPin);
		void heldPin.finally(() => this.warmupPinHolds.delete(heldPin));
		try {
			await this.ensurePipeline({
				mediaId,
				instanceKey,
				source,
				initialTime: time,
			});
			const generation = this.sessionGenerations.get(key) ?? 0;
			const pipeline = this.pipelines.get(key);
			if (!pipeline || !this.isCurrentSession(key, generation, sourceToken))
				return false;
			await pipeline.producer.scrubSeek(time, SCRUB_DEPTH);
			// Prefetch for playback handoff: scrubSeek leaves exactly one frame
			// buffered (SCRUB_DEPTH). An adjacent-clip prewarm that stops there
			// still starves the boundary — the render loop pulls at the clip
			// start while the feed loop is only just starting. Pump to the
			// normal playback depth so the boundary hands off with a full FIFO.
			pipeline.producer.pump();
			return true;
		} catch (error) {
			// Drop the held pin immediately on failure and cancel the hold timer
			// so it cannot decrement a sibling caller's pin after WARMUP_PIN_HOLD_MS.
			if (pinTimer !== null) {
				clearTimeout(pinTimer);
				pinTimer = null;
			}
			releasePin();
			resolveHold();
			throw error;
		}
	}

	/** Delayed warm-up pins in flight (see warmUp). */
	private readonly warmupPinHolds = new Set<Promise<void>>();
	/** How long a warm-up pin outlives the warm-up call itself. */
	private static readonly WARMUP_PIN_HOLD_MS = 2_000;

	/**
	 * Schedule an async scrubSeek to align the buffer to `timeSecs`.
	 * Coalesces rapid scrub events: only one seek runs at a time per
	 * pipeline; the latest requested time wins.
	 */
	private scheduleSeek(key: string, timeSecs: number): void {
		this.pendingSeekTime.set(key, timeSecs);
		if (this.seekInFlight.has(key)) return;

		const pipeline = this.pipelines.get(key);
		if (!pipeline) return;
		const generation = this.sessionGenerations.get(key) ?? 0;
		const seekToken = (this.seekTokens.get(key) ?? 0) + 1;
		this.seekTokens.set(key, seekToken);
		this.seekInFlight.add(key);
		const run = async (): Promise<void> => {
			try {
				while (
					this.pendingSeekTime.has(key) &&
					this.seekTokens.get(key) === seekToken &&
					this.isCurrentSession(key, generation)
				) {
					const target = this.pendingSeekTime.get(key);
					if (target === undefined) break;
					this.pendingSeekTime.delete(key);
					// A held frame can still cover the playhead after its decoder was released.
					if (
						pipeline.producer.frameCoversTime(target) &&
						!pipeline.producer.needsReanchor(target)
					)
						break;
					const depth = this.scrubbing ? SCRUB_DEPTH : undefined;
					const onPreview = () => {
						if (this.isCurrentSession(key, generation)) this.notify();
					};
					const t0 = performance.now();
					await pipeline.producer.scrubSeek(target, depth, onPreview);
					if (
						!this.isCurrentSession(key, generation) ||
						this.seekTokens.get(key) !== seekToken
					)
						break;
					const dt = performance.now() - t0;
					this.seekDurationsMs.push(dt);
					if (this.seekDurationsMs.length > VideoCache.SEEK_RING_CAP) {
						this.seekDurationsMs.shift();
					}
				}
			} finally {
				if (this.seekTokens.get(key) === seekToken) {
					this.seekInFlight.delete(key);
				}
				this.releasePausedBuffers(key);
				this.notify();
			}
		};
		void run();
	}

	// ── Lifecycle helpers (internal) ─────────────────────────────

	/**
	 * Dispose a single pipeline by its pipelineKey. Internal entry point for
	 * all teardown paths (attach reconcile, source change, backend epoch).
	 */
	private clearPipeline(key: string): void {
		if (this.pausedPreviewDecode?.key === key) this.takePausedPreviewDecode();
		this.nextSessionGeneration(key);
		this.seekTokens.set(key, (this.seekTokens.get(key) ?? 0) + 1);
		this.clearInstanceRearFrameForKey(key);
		const pipeline = this.pipelines.get(key);
		if (pipeline) {
			pipeline.producer.cancelPendingDecode();
			pipeline.producer.dispose();
			this.pipelines.delete(key);
		}
		const input = this.inputs.get(key);
		if (input) {
			input.dispose();
			this.inputs.delete(key);
		}
		this.initPromises.delete(key);
		this.failed.delete(key);
		this.sessionSources.delete(key);
		this.seekInFlight.delete(key);
		this.pendingSeekTime.delete(key);
	}

	private clearInstanceRearFrameForKey(key: string): void {
		const separator = key.indexOf("::");
		if (separator < 0) return;
		const instanceKey = key.slice(separator + 2);
		this.instanceRearFrames.delete(instanceKey);
	}

	private keysForMediaId(mediaId: string): string[] {
		const keys = new Set<string>();
		for (const key of [
			...this.pipelines.keys(),
			...this.inputs.keys(),
			...this.initPromises.keys(),
			...this.failed,
			...this.sessionSources.keys(),
			...this.seekInFlight,
			...this.pendingSeekTime.keys(),
			...this.pinnedKeys.keys(),
		]) {
			if (mediaIdOfKey(key) === mediaId) keys.add(key);
		}
		return [...keys];
	}

	/**
	 * Dispose every pipeline for a given mediaId (all instances). Used by
	 * asset-deletion flows (media-manager) that don't know which specific
	 * clip instances exist.
	 */
	clearVideo({ mediaId }: { mediaId: string }): void {
		for (const key of this.keysForMediaId(mediaId)) this.clearPipeline(key);
		this.instanceRearFrames.clear();
	}

	/**
	 * Close every decoder session a surface owns (see `sourceInstanceKey`).
	 *
	 * Surface-owned sessions are keyed `${mediaId}::${owner}|${occurrence}` and
	 * are retained through their occurrence by `isKnown`; a one-shot capture
	 * surface (every auto-save project cover) would otherwise leave a decoder
	 * pair behind for as long as the clip stays on the timeline. The live
	 * timeline's sessions are unscoped, so an empty owner never matches.
	 */
	releaseSourceOwner(owner: string): void {
		if (!owner) return;
		const keys = new Set<string>([
			...this.pipelines.keys(),
			...this.inputs.keys(),
			...this.initPromises.keys(),
			...this.failed,
			...this.sessionSources.keys(),
			...this.seekInFlight,
			...this.pendingSeekTime.keys(),
			...this.pinnedKeys.keys(),
		]);
		for (const key of keys) {
			const separator = key.indexOf("::");
			if (separator < 0) continue;
			if (sourceOwnerOfInstanceKey(key.slice(separator + 2)) !== owner)
				continue;
			this.clearPipeline(key);
		}
		for (const instanceKey of [...this.instanceRearFrames.keys()]) {
			if (sourceOwnerOfInstanceKey(instanceKey) === owner) {
				this.instanceRearFrames.delete(instanceKey);
			}
		}
	}

	clearAll(): void {
		const keys = new Set([
			...this.pipelines.keys(),
			...this.inputs.keys(),
			...this.initPromises.keys(),
			...this.failed,
			...this.sessionSources.keys(),
			...this.seekInFlight,
			...this.pendingSeekTime.keys(),
			...this.pinnedKeys.keys(),
		]);
		for (const key of keys) this.clearPipeline(key);
		this.timelineKeys.clear();
		this.timelineSources.clear();
		this.pinnedKeys.clear();
	}

	private async ensurePipeline({
		mediaId,
		instanceKey,
		source,
		initialTime,
	}: {
		mediaId: string;
		instanceKey?: string;
		source: MediaSource;
		initialTime?: number;
	}): Promise<void> {
		const key = pipelineKeyOf(mediaId, instanceKey);
		const sourceToken = this.sourceToken(source);
		if (
			this.sessionSources.has(key) &&
			this.sessionSources.get(key) !== sourceToken
		) {
			this.clearPipeline(key);
		}
		if (this.failed.has(key)) return;
		if (this.pipelines.has(key)) return;
		const existing = this.initPromises.get(key);
		if (existing) {
			await existing;
			return;
		}
		const generation = this.nextSessionGeneration(key);
		this.sessionSources.set(key, sourceToken);
		const initPromise = this.initPipelineFor({
			key,
			source,
			generation,
			sourceToken,
			initialTime,
			webSdrColorSpace: this.source?.getWebSdrColorSpace?.(mediaId),
		});
		this.initPromises.set(key, initPromise);
		try {
			await initPromise;
		} catch (err) {
			if (this.isCurrentSession(key, generation, sourceToken)) {
				this.failed.add(key);
			}
			console.error(`[video-cache] pipeline init failed for ${key}:`, err);
		} finally {
			if (this.initPromises.get(key) === initPromise) {
				this.initPromises.delete(key);
			}
		}
	}

	private async initPipelineFor({
		key,
		source,
		generation,
		sourceToken,
		initialTime,
		webSdrColorSpace,
	}: {
		key: string;
		source: MediaSource;
		generation: number;
		sourceToken: number;
		initialTime?: number;
		webSdrColorSpace?: VideoColorSpaceInit;
	}): Promise<void> {
		const onFrameAvailable = () => {
			if (this.isCurrentSession(key, generation, sourceToken)) {
				this.notify();
			}
		};
		if (
			this.frameOutput === "preview" &&
			videoCacheDecodeBackend() === "native"
		) {
			if (
				!hasNativeVideoInvoke() ||
				(source.kind !== "native-path" &&
					source.kind !== "app-container-path" &&
					source.kind !== "content-uri")
			) {
				throw new Error(
					"native-preview-unavailable: the selected native provider requires an authorized local source and a host pixel adapter",
				);
			}
		}
		// Native-decoder pipeline: the worker bridges media_decode_frame to
		// the native codec and materializes its pixels for the Worker. Local
		// paths and Android content URIs retain their identity; the host resolves
		// the authorized locator at its native boundary.
		if (
			this.frameOutput === "preview" &&
			(source.kind === "native-path" ||
				source.kind === "app-container-path" ||
				source.kind === "content-uri") &&
			hasNativeVideoInvoke() &&
			videoCacheDecodeBackend() === "native"
		) {
			const native = initNativePipeline({
				source,
				mediaId: key,
				path: source.kind === "content-uri" ? source.uri : source.path,
				pluginId: videoCacheNativePluginId(),
				onFrameAvailable,
				initialTime,
			});
			if (native !== null) {
				await native.ready;
				if (
					!this.isKnown(key) ||
					!this.isCurrentSession(key, generation, sourceToken) ||
					this.pipelines.has(key)
				) {
					await native.pipeline.producer.release();
					return;
				}
				const nativeProducer = native.pipeline.producer as NativeProducer;
				native.pipeline.frameRate = nativeProducer.frameRate || 30;
				native.pipeline.frameCount = nativeProducer.frameCount;
				native.pipeline.isDualTrack = nativeProducer.isDualTrack;
				syncProducerPlaybackState({
					producer: native.pipeline.producer,
					playbackActive: this.playbackActive,
				});
				this.pipelines.set(key, native.pipeline);
				this.notify();
				return;
			}
		}
		const input = new Input({
			source: mediaInputSourceAdapter.create(source),
			formats: ALL_FORMATS,
		});
		try {
			const pipeline = await initPipeline({
				input,
				videoTrack: this.sourceVideoTrack,
				webSdrColorSpace,
				onFrameAvailable,
				cloneOutputFrames: this.cloneOutputFrames,
				initialTime,
				onFatalDecoderError: (err) => {
					// Decode/feed or seek-rebuild failures retire the whole
					// producer; remove its cache entry so the next access rebuilds
					// fresh instead of retrying a failed pipeline. Guarded
					// by the current session so a stale producer's error cannot
					// destroy a newer pipeline under the same key.
					if (this.isCurrentSession(key, generation, sourceToken)) {
						console.warn(
							`[video-cache] dropping pipeline ${key} after fatal decoder error:`,
							String(err).slice(0, 120),
						);
						this.clearPipeline(key);
						this.notify();
					}
				},
			});
			if (
				!this.isKnown(key) ||
				!this.isCurrentSession(key, generation, sourceToken) ||
				this.pipelines.has(key)
			) {
				await pipeline.producer.release();
				input.dispose();
				return;
			}
			syncProducerPlaybackState({
				producer: pipeline.producer,
				playbackActive: this.playbackActive,
			});
			this.pipelines.set(key, pipeline);
			this.inputs.set(key, input);
			this.notify();
		} catch (err) {
			input.dispose();
			throw err;
		}
	}

	// ── Telemetry ────────────────────────────────────────────────

	getStats(): VideoCacheStats {
		const pipelines: Record<string, PairedProducerSnapshot> = {};
		for (const [key, pipeline] of this.pipelines) {
			pipelines[key] = pipeline.producer.getSnapshot();
		}
		const seeks = this.seekDurationsMs;
		return {
			totalPipelines: this.pipelines.size,
			dualTrack: Array.from(this.pipelines.values()).filter(
				(p) => p.isDualTrack,
			).length,
			seekInFlight: this.seekInFlight.size,
			pendingSeek: this.pendingSeekTime.size,
			scrubbing: this.scrubbing,
			playbackActive: this.playbackActive,
			decodeBackendEpoch: this.decodeBackendEpoch,
			sessionGenerations: Object.fromEntries(this.sessionGenerations),
			seekDurationsMs: {
				count: seeks.length,
				min: seeks.length > 0 ? Math.min(...seeks) : 0,
				max: seeks.length > 0 ? Math.max(...seeks) : 0,
				avg:
					seeks.length > 0
						? seeks.reduce((a, b) => a + b, 0) / seeks.length
						: 0,
				p50: percentile(seeks, 50),
				p95: percentile(seeks, 95),
				p99: percentile(seeks, 99),
			},
			pipelines,
		};
	}

	getPreviewDecodeDiagnostics(): readonly PreviewDecodeDiagnostic[] {
		return Object.entries(this.getStats().pipelines).map(([key, snapshot]) => ({
			mediaId: mediaIdOfKey(key),
			pipelineKey: key,
			fifoLen: snapshot.fifoLen,
			fifoCap: snapshot.fifoCap,
			pending0: snapshot.pending0,
			pending1: snapshot.pending1,
			lastDecodedIndex: snapshot.lastDecodedIndex,
			outputCursor: snapshot.outputCursor,
			hasHeldFrame: snapshot.hasHeldFrame,
			heldFrameIndex: snapshot.heldFrameIndex,
			fifoHeadIndex: snapshot.fifoHeadIndex,
			fifoTailIndex: snapshot.fifoTailIndex,
			seeking: snapshot.seeking,
			state: snapshot.state,
			latestAccessPath:
				snapshotPreviewFrameDiagnostics().find(
					(diagnostic) => diagnostic.pipelineKey === key,
				)?.accessPath ?? null,
		}));
	}
}
// ── Module-private helpers ───────────────────────────────────

/** Wrap a PairedFrameOutput as a WrappedVideoFrame (no copies). */
function wrapOutput(
	output: PairedFrameOutput,
	videoFrame: VideoFrame = output.frame0,
): WrappedVideoFrame {
	const pairedRear: SyncedRearFrame | null = output.frame1
		? {
				kind: "video-frame",
				source: output.frame1,
				width: output.frame1.displayWidth,
				height: output.frame1.displayHeight,
				timestamp: output.frame1.timestamp / 1_000_000,
			}
		: null;
	return {
		kind: "video-frame",
		source: videoFrame,
		width: videoFrame.displayWidth,
		height: videoFrame.displayHeight,
		timestamp:
			videoFrame === output.frame0
				? output.timestamp
				: videoFrame.timestamp / 1_000_000,
		duration: output.duration,
		sampleIndex: videoFrame === output.frame0 ? output.sampleIndex : undefined,
		pairedRear,
	};
}

function percentile(arr: number[], p: number): number {
	if (arr.length === 0) return 0;
	const sorted = [...arr].sort((a, b) => a - b);
	const idx = Math.min(
		sorted.length - 1,
		Math.floor((p / 100) * sorted.length),
	);
	return sorted[idx];
}

export const videoCache = new VideoCache();

// Telemetry: expose stats helper for devtools console.
interface RimecutTelemetryGlobal {
	__rimecut_stats?: () => VideoCacheStats;
}
(globalThis as unknown as RimecutTelemetryGlobal).__rimecut_stats = () =>
	videoCache.getStats();
