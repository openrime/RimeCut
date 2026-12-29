import { CodecWorkQueue } from "@rimecut/api/shared";
import type { MediaSource } from "@rimecut/api";
import { validateCodecSource } from "./source-admission";
import {
	getWorkerNativeBinaryInvoke,
	type WorkerNativeBinaryInvoke,
} from "../../lib/headless/worker-native-binary";
/**
 * Native decode runs through the host bridge. The explicit readback adapter
 * materializes current RGBA pixels as real VideoFrames for browser GPU use.
 * Each producer serializes decode/readback, owns a generation-qualified media
 * alias, and drains all in-flight work before closing that alias.
 */
import type {
	PairedFrameOutput,
	PairedProducerSnapshot,
	PairedProducerState,
} from "./paired-producer";

export type NativeFrameOutput = PairedFrameOutput;

interface NativeMediaInfo {
	readonly width: number;
	readonly height: number;
	readonly durationSecs: number;
	readonly frameRate: number;
	readonly videoTrackCount: number;
}

/** `media_decode_frame` answer: the texture plus the demux identity of the
 * picture actually published. `sampleIndex` is null on platforms whose
 * decoder does not expose a sample number. */
interface NativeDecodedFrame {
	readonly textureId: string;
	readonly timestampSecs: number;
	readonly durationSecs: number | null;
	readonly sampleIndex: number | null;
}

interface NativeDecodeDemand {
	readonly exact: boolean;
	readonly sequential: boolean;
}

const NATIVE_DECODE_PENDING_DEADLINE_MS = 5_000;

function isNativePendingDecodeError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.includes("native-frame-pending:");
}

function yieldNativePendingDecode(error: unknown): Promise<void> {
	const message = error instanceof Error ? error.message : String(error);
	if (
		message.includes("filling the packet ring") &&
		typeof MessageChannel !== "undefined"
	) {
		return new Promise((resolve) => {
			const channel = new MessageChannel();
			channel.port1.onmessage = () => {
				channel.port1.close();
				resolve();
			};
			channel.port2.postMessage(null);
			channel.port2.close();
		});
	}
	return new Promise((resolve) => setTimeout(resolve, 1));
}

function isNativeDecodedFrame(value: unknown): value is NativeDecodedFrame {
	return (
		typeof value === "object" &&
		value !== null &&
		"textureId" in value &&
		typeof value.textureId === "string" &&
		value.textureId.length > 0 &&
		"timestampSecs" in value &&
		typeof value.timestampSecs === "number" &&
		Number.isFinite(value.timestampSecs) &&
		"durationSecs" in value &&
		(value.durationSecs === null ||
			(typeof value.durationSecs === "number" &&
				Number.isFinite(value.durationSecs) &&
				value.durationSecs > 0)) &&
		"sampleIndex" in value &&
		(value.sampleIndex === null ||
			(typeof value.sampleIndex === "number" &&
				Number.isSafeInteger(value.sampleIndex) &&
				value.sampleIndex >= 0))
	);
}

interface Options {
	readonly mediaId: string;
	readonly path: string;
	readonly source?: MediaSource;
	readonly pluginId?: string;
	readonly onFrameAvailable?: () => void;
}

/** Executor installed by the headless worker handler (see
 * `setNativeVideoInvokeExecutor`). Null outside a bridged worker. */
type NativeInvokeExecutor = <T>(
	pluginId: string,
	command: string,
	payload?: unknown,
) => Promise<T>;

let nativeInvokeExecutor: NativeInvokeExecutor | null = null;
let activeNativeVideoPluginId = "native-codec";

export function setActiveNativeVideoPluginId(pluginId: string): void {
	activeNativeVideoPluginId = pluginId || "native-codec";
}

export function getActiveNativeVideoPluginId(): string {
	return activeNativeVideoPluginId;
}

/** The worker handler owns the bridge lifetime; installing null on teardown
 * keeps a disposed worker from answering with a dead scope. */
export function setNativeVideoInvokeExecutor(
	executor: NativeInvokeExecutor | null,
): void {
	nativeInvokeExecutor = executor;
}

export function hasNativeVideoInvoke(): boolean {
	return nativeInvokeExecutor !== null;
}

const nativeProducers = new Set<NativeProducer>();
let suspended = false;
export function resumeNativeProducers(): void {
	suspended = false;
}
export async function releaseNativeProducers(): Promise<void> {
	suspended = true;
	const outcomes = await Promise.allSettled(
		[...nativeProducers].map((producer) => producer.release()),
	);
	const errors = outcomes.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	if (errors.length)
		throw new AggregateError(errors, "native producer drain failed");
}

export class NativeProducer {
	private readonly generation = crypto.randomUUID();
	private textureBridge: WorkerNativeBinaryInvoke | null = null;
	private readonly textureIds = new Set<string>();
	private readonly executor: NativeInvokeExecutor | null = nativeInvokeExecutor;
	private readonly pluginId: string;
	private invokeCodec<T>(command: string, payload: unknown): Promise<T> {
		if (!this.executor)
			return Promise.reject(new Error("native plugin bridge is unavailable"));
		const executor = this.executor;
		return executor<T>(this.pluginId, command, payload);
	}
	private readonly pending = new Set<Promise<unknown>>();
	private readonly decodeQueue = new CodecWorkQueue();
	private closing: Promise<void> | null = null;
	private track<T>(promise: Promise<T>): Promise<T> {
		this.pending.add(promise);
		void promise.then(
			() => this.pending.delete(promise),
			() => this.pending.delete(promise),
		);
		return promise;
	}
	async release(): Promise<void> {
		if (this.closing) return this.closing;
		this.disposed = true;
		this.decodeQueue.invalidate();
		this.prefetchQueuedTime = null;
		this.closing = (async () => {
			await Promise.allSettled([...this.pending]);
			const primaryId = this.nativeMediaId;
			this.nativeMediaId = null;
			this.rearNativeMediaId = null;
			this.held?.frame0.close();
			this.held?.frame1?.close();
			this.held = null;
			if (this.textureBridge && this.textureIds.size) {
				await this.textureBridge(
					"host-preview",
					"release-textures",
					new TextEncoder().encode(
						JSON.stringify({ textureIds: [...this.textureIds] }),
					),
				);
				this.textureIds.clear();
			}
			// A retired decode may still have an unpublished plane lease. Its
			// host texture release signals the producer before decoder teardown.
			if (primaryId !== null)
				await this.invokeCodec("media_close", { mediaId: primaryId });
			nativeProducers.delete(this);
		})();
		return this.closing;
	}
	private readonly mediaId: string;
	private readonly path: string;
	private readonly source: MediaSource | undefined;
	private info: NativeMediaInfo | null = null;
	private nativeMediaId: string | null = null;
	private rearNativeMediaId: string | null = null;
	private held: NativeFrameOutput | null = null;
	private prefetchInFlight = false;
	private prefetchQueuedTime: number | null = null;
	private disposed = false;
	private state: PairedProducerState = "paused";
	private readonly onFrameAvailable?: () => void;
	private lastDecodedIndex = -1;

	constructor(options: Options) {
		nativeProducers.add(this);
		this.mediaId = options.mediaId;
		this.path = options.path;
		this.source = options.source;
		this.pluginId = options.pluginId ?? activeNativeVideoPluginId;
		this.onFrameAvailable = options.onFrameAvailable;
	}

	get frameRate(): number {
		return this.info?.frameRate ?? 0;
	}

	get frameCount(): number {
		const info = this.info;
		return info
			? Math.max(1, Math.round(info.durationSecs * info.frameRate))
			: 0;
	}

	get isDualTrack(): boolean {
		return this.rearNativeMediaId !== null;
	}

	init(initialTime: number | null): Promise<void> {
		return this.track(this.open(initialTime));
	}
	private async open(initialTime: number | null): Promise<void> {
		if (suspended || this.disposed)
			throw new Error("native preview session is suspended");
		const primaryId = `${this.mediaId}::worker::${this.generation}`;
		// `media_open` parses the container once and registers every track:
		// track 0 under `primaryId`, track 1 under `primaryId:rear`. Opening
		// the rear track separately parsed the whole sample table again.
		const info = await this.invokeCodec<NativeMediaInfo>("media_open", {
			mediaId: primaryId,
			path: this.path,
		});
		this.nativeMediaId = primaryId;
		this.info = info;
		this.rearNativeMediaId =
			info.videoTrackCount >= 2 ? `${primaryId}:rear` : null;
		if (info.videoTrackCount >= 2) {
			if (!this.source)
				throw new Error(
					"Native camera admission requires its authorized MediaSource",
				);
			await validateCodecSource(this.source, info.videoTrackCount);
		}
		if (initialTime !== null && initialTime > 0) {
			await this.decodeAt(initialTime, { exact: true, sequential: false });
		}
	}

	setState(state: PairedProducerState): void {
		this.state = state;
	}

	peekCurrent(): NativeFrameOutput | null {
		return this.held;
	}

	frameCoversTime(timeSecs: number): boolean {
		const held = this.held;
		if (held === null) return false;
		return (
			timeSecs >= held.timestamp &&
			timeSecs < held.timestamp + Math.max(held.duration, 1e-6)
		);
	}

	/**
	 * Native decode has no synchronous advance path: the request/answer bridge
	 * only moves the held frame once the answer lands. Report whether the held
	 * frame already covers the target so the caller routes a miss through
	 * `scrubSeek`, which decodes the exact target instead of pumping a stale
	 * frame forward one sample at a time.
	 */
	advanceTo(timeSecs: number): boolean {
		return this.held !== null && this.frameCoversTime(timeSecs);
	}

	needsReanchor(timeSecs: number): boolean {
		return this.held === null || this.held.timestamp > timeSecs;
	}

	pullAtTime(timeSecs: number): NativeFrameOutput | null {
		const held = this.held;
		if (held !== null && this.frameCoversTime(timeSecs)) return held;
		void this.decodeAndHold(timeSecs);
		return held;
	}

	pump(): void {
		const info = this.info;
		if (info === null || this.held === null || this.isFeedEos) return;
		const next = this.held.timestamp + this.held.duration;
		if (next <= info.durationSecs) void this.decodeAndHold(next);
	}

	async scrubSeek(
		targetSecs: number,
		_depth?: number,
		onPreview?: () => void,
	): Promise<void> {
		const frame = await this.decodeAt(targetSecs, {
			exact: true,
			sequential: false,
		});
		if (frame !== null && onPreview) onPreview();
	}

	sampleAt(timeSecs: number): Promise<NativeFrameOutput | null> {
		return this.decodeAt(timeSecs, { exact: true, sequential: false });
	}

	cancelPendingDecode(): void {
		this.decodeQueue.invalidate();
		this.prefetchQueuedTime = null;
	}

	get fifoTailTimestamp(): number | null {
		return this.held?.timestamp ?? null;
	}

	get isFeedEos(): boolean {
		const info = this.info;
		const held = this.held;
		return (
			info !== null &&
			held !== null &&
			held.timestamp + held.duration >=
				info.durationSecs - Math.max(1, info.durationSecs) * Number.EPSILON * 4
		);
	}

	get currentRear(): NativeFrameOutput | null {
		const held = this.held;
		return held !== null && held.frame1 !== null ? this.held : null;
	}

	getRearPairAtTime(_timeSecs: number): NativeFrameOutput | null {
		return this.currentRear;
	}

	getSnapshot(): PairedProducerSnapshot {
		const heldIndex = this.held?.sampleIndex ?? -1;
		return {
			fifoLen: this.held !== null ? 1 : 0,
			fifoCap: 1,
			fifoTarget: 1,
			stagingSize: 0,
			stagingCap: 0,
			pending0: this.prefetchInFlight ? 1 : 0,
			pending1: 0,
			lastDecodedIndex: this.lastDecodedIndex,
			seeking: false,
			eos: this.isFeedEos,
			evictCount: 0,
			stallCount: 0,
			feedTicks: 0,
			msSinceLastPush: 0,
			isDualTrack: this.isDualTrack,
			state: this.state,
			outputCursor: this.lastDecodedIndex + 1,
			hasHeldFrame: this.held !== null,
			heldFrameIndex: heldIndex,
			fifoHeadIndex: heldIndex,
			fifoTailIndex: heldIndex,
			gpuBudgetMiB: 0,
		};
	}

	dispose(): void {
		void this.release().catch((error) =>
			console.error("native preview release failed", error),
		);
	}

	private decodeAt(
		timeSecs: number,
		demand: NativeDecodeDemand,
	): Promise<NativeFrameOutput | null> {
		const result = this.decodeQueue.runLatest(
			(isCurrent) => this.decode(timeSecs, demand, isCurrent),
			null,
		);
		return this.track(result);
	}

	private async decodeTrackUntilReady(
		mediaId: string,
		timeSecs: number,
		demand: NativeDecodeDemand,
		isCurrent: () => boolean,
	): Promise<NativeDecodedFrame | null> {
		const deadline = Date.now() + NATIVE_DECODE_PENDING_DEADLINE_MS;
		const payload: Record<string, unknown> = { mediaId, timeSecs };
		if (demand.exact) payload.exact = true;
		if (demand.sequential) payload.sequential = true;
		while (!this.disposed && !suspended && isCurrent()) {
			try {
				return await this.invokeCodec<NativeDecodedFrame>(
					"media_decode_frame",
					payload,
				);
			} catch (error) {
				if (this.disposed || suspended || !isCurrent()) {
					return null;
				}
				if (
					(!demand.exact && !demand.sequential) ||
					!isNativePendingDecodeError(error) ||
					Date.now() >= deadline
				) {
					throw error;
				}
				await yieldNativePendingDecode(error);
			}
		}
		return null;
	}

	private async decode(
		timeSecs: number,
		demand: NativeDecodeDemand,
		isCurrent: () => boolean,
	): Promise<NativeFrameOutput | null> {
		const primaryId = this.nativeMediaId;
		const rearId = this.rearNativeMediaId;
		if (primaryId === null || this.disposed || suspended || !isCurrent())
			return null;
		const [primaryOutcome, rearOutcome] = await Promise.allSettled([
			this.decodeTrackUntilReady(primaryId, timeSecs, demand, isCurrent),
			rearId !== null
				? this.decodeTrackUntilReady(rearId, timeSecs, demand, isCurrent)
				: Promise.resolve(null),
		]);
		this.textureBridge ??= getWorkerNativeBinaryInvoke();
		for (const outcome of [primaryOutcome, rearOutcome]) {
			if (
				outcome.status === "fulfilled" &&
				outcome.value &&
				isNativeDecodedFrame(outcome.value)
			) {
				this.textureIds.add(outcome.value.textureId);
			}
		}
		if (primaryOutcome.status === "rejected") {
			throw primaryOutcome.reason;
		}
		if (rearOutcome.status === "rejected") {
			throw rearOutcome.reason;
		}
		const primary = primaryOutcome.value;
		const rear = rearOutcome.value;
		if (
			this.disposed ||
			suspended ||
			!isCurrent() ||
			primary === null ||
			(rearId !== null && rear === null)
		)
			return null;
		if (
			!isNativeDecodedFrame(primary) ||
			(rear !== null && !isNativeDecodedFrame(rear))
		) {
			throw new Error(
				"invalid native decoded frame identity; rebuild the native codec plugin",
			);
		}
		const previous = this.held;
		const next = await this.buildFrame(primary, rear);
		if (this.disposed || suspended || !isCurrent()) {
			next.frame0.close();
			next.frame1?.close();
			return null;
		}
		this.held = next;
		previous?.frame0.close();
		previous?.frame1?.close();
		this.lastDecodedIndex = this.held.sampleIndex;
		this.onFrameAvailable?.();
		return this.held;
	}

	private async decodeAndHold(timeSecs: number): Promise<void> {
		if (this.prefetchInFlight) {
			this.prefetchQueuedTime = timeSecs;
			return;
		}
		this.prefetchInFlight = true;
		try {
			await this.decodeAt(timeSecs, {
				exact: false,
				sequential: this.held !== null,
			});
		} finally {
			this.prefetchInFlight = false;
			const queued = this.prefetchQueuedTime;
			this.prefetchQueuedTime = null;
			if (queued !== null && !this.disposed && !suspended) {
				void this.decodeAndHold(queued);
			}
		}
	}

	private async buildFrame(
		primary: NativeDecodedFrame,
		paired: NativeDecodedFrame | null,
	): Promise<NativeFrameOutput> {
		const info = this.info;
		const width = info?.width ?? 0;
		const height = info?.height ?? 0;
		const frameDuration =
			primary.durationSecs ?? 1 / Math.max(1, info?.frameRate ?? 30);
		// The decoder answers with the picture it resolved to. Report that
		// identity: the playhead clock, `frameCoversTime` and the preview
		// diagnostics all clamp on it, so claiming the request time would let
		// the timeline run ahead of a decoder that is still chasing.
		const timestamp = primary.timestampSecs;
		const sampleIndex =
			primary.sampleIndex ?? Math.max(0, Math.round(timestamp / frameDuration));
		const carrier = async (
			decoded: NativeDecodedFrame,
			carrierTime: number,
		): Promise<VideoFrame> => {
			const read = getWorkerNativeBinaryInvoke();
			if (!read)
				throw new Error(
					"native-preview-unavailable: no pixel materialization adapter",
				);
			const pixels = await read(
				"host-preview",
				"read-texture-rgba",
				new TextEncoder().encode(
					JSON.stringify({ textureId: decoded.textureId, width, height }),
				),
			);
			if (pixels.byteLength !== width * height * 4)
				throw new Error("invalid native preview RGBA length");
			return new VideoFrame(pixels, {
				format: "RGBA",
				codedWidth: width,
				codedHeight: height,
				timestamp: Math.round(carrierTime * 1_000_000),
			});
		};
		const rearTimestamp = paired?.timestampSecs ?? timestamp;
		const frame0 = await carrier(primary, timestamp);
		let frame1: VideoFrame | null = null;
		try {
			frame1 = paired !== null ? await carrier(paired, rearTimestamp) : null;
		} catch (error) {
			frame0.close();
			throw error;
		}
		return {
			frame0,
			frame1,
			timestamp,
			duration: frameDuration,
			sampleIndex,
		};
	}
}
