import { invokeNative } from "../tauri/native-plugin";
import { invokeCommand } from "../tauri/commands";
import type {
	NativeDecodedFrame as NativeDecodedFrameResponse,
	NativeVideoInfo,
} from "../tauri/native-codec-protocol";
import {
	MEDIA_THUMBNAIL_HEADER_BYTES,
	MEDIA_THUMBNAIL_MAX_DIMENSION,
} from "../tauri/native-codec-protocol.generated";
import type { DecodedFrame, MediaSource, RimeCutPlatform } from "@rimecut/api";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { occurrenceOfSourceInstanceKey } from "@rimecut/api/plugin";
import { sourceOwnerOfInstanceKey } from "@rimecut/api/plugin";
import {
	getNativeMediaFramePolicy,
	getNativeTrackIdentity,
	initializeNativeMediaPolicy,
} from "@rimecut/media-telemetry";
import type { NativeMediaFramePolicy } from "@rimecut/media-telemetry";
import { retainedProbeRegistry } from "./native-probe-registry";
import { writeToTemp } from "./native-file-source";
import { decodingSampler } from "@/lib/status-bar/raf-sampler";
import type { NativePreviewClock } from "@/services/video-cache/service";
import { getGpuMemoryBudget } from "@/services/video-cache/gpu-budget";
import { PlaybackScheduler } from "@/services/video-cache/playback-scheduler";

const WINDOWS_PREVIEW_TEXTURE_SLOTS = [
	"frame",
	"frame:0",
	"frame:1",
	"frame:2",
	"frame:3",
	"frame:4",
] as const;

type NativeDecodedFrame = Extract<
	DecodedFrame,
	{ readonly kind: "native-texture" }
> & {
	readonly duration: number;
};

type OpenedMedia = {
	durationSeconds: number;
	width: number;
	height: number;
	frameRate: number;
	readonly nativeMediaId: string;
	readonly generation: number;
	readonly sourceIdentity: string;
};

type CachedFrame = NativeDecodedFrame;

export function paintNativeThumbnail(
	bytes: number[],
	canvas: HTMLCanvasElement,
): { width: number; height: number; timestampSecs: number } | null {
	const buffer = new Uint8Array(bytes).buffer;
	if (buffer.byteLength < MEDIA_THUMBNAIL_HEADER_BYTES) return null;
	const view = new DataView(buffer);
	const width = view.getUint32(0, true);
	const height = view.getUint32(4, true);
	const timestampSecs = view.getFloat64(8, true);
	if (
		width === 0 ||
		height === 0 ||
		width > MEDIA_THUMBNAIL_MAX_DIMENSION ||
		height > MEDIA_THUMBNAIL_MAX_DIMENSION ||
		!Number.isFinite(timestampSecs) ||
		buffer.byteLength !== MEDIA_THUMBNAIL_HEADER_BYTES + width * height * 4
	) {
		return null;
	}
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext("2d");
	if (!context) return null;
	context.putImageData(
		new ImageData(
			new Uint8ClampedArray(buffer, MEDIA_THUMBNAIL_HEADER_BYTES),
			width,
			height,
		),
		0,
		0,
	);
	return { width, height, timestampSecs };
}

export function nativeFramePolicy({
	time,
	frameRate,
	cachedFrameTimestampSeconds,
	cachedFrameDurationSeconds,
}: {
	time: number;
	frameRate: number;
	cachedFrameTimestampSeconds?: number;
	cachedFrameDurationSeconds?: number;
}): NativeMediaFramePolicy | undefined {
	return getNativeMediaFramePolicy({
		requestedTimeSeconds: time,
		frameRate,
		cachedFrameTimestampSeconds,
		cachedFrameDurationSeconds,
	});
}

export function shouldPublishNativeFrame(
	playbackActive: boolean,
	scrubbing: boolean,
): boolean {
	return playbackActive || scrubbing;
}

export function hasBlockingNativeSeek(pendingDecodeCount: number): boolean {
	// A pending decode can already have replaced one of the native textures,
	// even while its paired frame has not been published to the JS cache.
	return pendingDecodeCount > 0;
}

const NATIVE_PATHS_STORAGE_KEY = "rimecut:nativePaths";
const NATIVE_PLAYBACK_QUEUE_DEPTH = 3;
let nextNativeCacheIdentity = 0;
const nativePlaybackOwners = new Map<string, number>();

function nativePlaybackQueueDepth(owner: string, bytesPerPair: number): number {
	nativePlaybackOwners.set(owner, bytesPerPair);
	const aggregateCost = [...nativePlaybackOwners.values()].reduce(
		(total, cost) => total + cost,
		0,
	);
	const fairBytes = getGpuMemoryBudget() * (bytesPerPair / aggregateCost);
	const residentPairs = Math.floor(fairBytes / bytesPerPair);
	// Reserve the held image and one renderer-owned image. Count an in-flight
	// decode as queue occupancy and keep one lookahead as the pipeline floor.
	return Math.max(1, Math.min(NATIVE_PLAYBACK_QUEUE_DEPTH, residentPairs - 2));
}

function loadNativePathRegistry(): Map<string, string> {
	try {
		const raw = localStorage.getItem(NATIVE_PATHS_STORAGE_KEY);
		if (raw) return new Map(JSON.parse(raw));
	} catch {}
	return new Map();
}

function saveNativePathRegistry(registry: Map<string, string>): void {
	try {
		localStorage.setItem(
			NATIVE_PATHS_STORAGE_KEY,
			JSON.stringify([...registry]),
		);
	} catch {}
}

export class NativeVideoCache {
	private readonly invoke: typeof invokeNative;
	private readonly cacheIdentity = ++nextNativeCacheIdentity;
	private readonly analysisLuma = new WeakMap<
		OpenedMedia,
		{ enabled: boolean; ready: Promise<boolean> }
	>();
	private readonly lumaOwners = new Set<string>();

	constructor(
		invoke: typeof invokeNative = invokeNative,
		private readonly platform: RimeCutPlatform = getCurrentPlatform(),
		private readonly releaseNativeTexture: (
			id: string,
			retainImage?: boolean,
		) => Promise<unknown> = async () => {},
		private readonly publishPlaybackPair: (
			frame: CachedFrame,
			info: OpenedMedia,
		) => Promise<void> = async () => {},
		private readonly setAnalysisLuma: (
			mediaIds: readonly string[],
			enabled: boolean,
		) => Promise<boolean> = async () => false,
	) {
		this.invoke = invoke;
	}

	private opened = new Map<string, OpenedMedia>();
	private openPromises = new Map<
		string,
		{ generation: number; sourceIdentity: string; promise: Promise<void> }
	>();
	private frameCache = new Map<string, CachedFrame>();
	private prefetchedFrames = new Map<string, CachedFrame>();
	private readonly decodedQueues = new Map<
		string,
		PlaybackScheduler<CachedFrame>
	>();
	private pendingDecodes = new Map<string, Promise<void>>();
	private playbackQueueDepths = new Map<string, number>();
	private readonly playbackSeeds = new Map<string, Set<string>>();
	private readonly playbackSeedsInFlight = new Set<string>();
	private readonly playbackSeedPromises = new Map<string, Promise<void>>();
	private lastDecodedFrames = new Map<
		string,
		{ sampleIndex: number; timestamp: number }
	>();
	private readonly playbackSchedule = new PlaybackScheduler<void>();
	private get seekRevision(): number {
		return this.playbackSchedule.seekRevision;
	}
	private get playbackRevision(): number {
		return this.playbackSchedule.playbackRevision;
	}
	private readonly soughtOwners = new Set<string>();
	private readonly orderedPairs = new Map<
		string,
		{ from: CachedFrame; signal: AbortSignal }
	>();
	private listeners = new Set<() => void>();
	private nativePathRegistry = loadNativePathRegistry();
	private pairedTracks = new Map<string, string>();
	private rearFrameCache = new Map<string, CachedFrame>();
	private sourceUnsub: (() => void) | null = null;
	private sessionGenerations = new Map<string, number>();
	private fileSourceIds = new WeakMap<File, number>();
	private nextFileSourceId = 0;
	private get playbackActive(): boolean {
		return this.playbackSchedule.playbackActive;
	}
	private get scrubbing(): boolean {
		return this.playbackSchedule.scrubbing;
	}
	/** Every `media_close` this cache has issued and not yet seen settle. */
	private closePromises = new Set<Promise<void>>();
	/** Decode/thumbnail reads in flight, so a session release can await them. */
	private sessionReads = new Set<Promise<unknown>>();
	/**
	 * Set by `releaseAll({ suspend: true })` for a codec-switch teardown and
	 * cleared only by an explicit decode-backend reactivation
	 * (`resumeSessions`). A plain `clearAll`/`releaseAll` leaves the gate as it
	 * was, so reused caches keep opening new decoder sessions.
	 */
	private sessionsSuspended = false;
	private releasePromise: Promise<void> | null = null;

	private resolveSessionKey(mediaId: string, instanceKey?: string): string {
		return instanceKey && instanceKey !== mediaId
			? `${mediaId}::${instanceKey}`
			: mediaId;
	}

	/**
	 * Track a decode/thumbnail read so `releaseAll` can await it before the
	 * host closes the sessions it addresses. Failures stay with the caller;
	 * this only observes settlement.
	 */
	private trackSessionRead<T>(operation: Promise<T>): Promise<T> {
		this.sessionReads.add(operation);
		const settle = () => {
			this.sessionReads.delete(operation);
		};
		void operation.then(settle, settle);
		return operation;
	}

	/**
	 * Allow decoder opens again. Called by the native codec backend's decode
	 * activation; a release with `suspend: true` blocks opens until then so a
	 * late decode cannot repopulate a released session.
	 */
	isSuspended(): boolean {
		return this.sessionsSuspended;
	}

	resumeSessions(): void {
		this.sessionsSuspended = false;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private commitDecodedPrimary(sessionKey: string, frame: CachedFrame): void {
		this.frameCache.set(sessionKey, frame);
		this.recordDecodedPrimary(sessionKey, frame);
	}

	private recordDecodedPrimary(sessionKey: string, frame: CachedFrame): void {
		// Native completions are not WebCodecs output callbacks. Count the
		// primary once per new decoded sample; the paired rear and thumbnail
		// captures do not represent an additional playback frame.
		if (frame.kind !== "native-texture") return;
		const previous = this.lastDecodedFrames.get(sessionKey);
		if (
			!previous ||
			previous.sampleIndex !== frame.sampleIndex ||
			previous.timestamp !== frame.timestamp
		)
			decodingSampler.tick();
		this.lastDecodedFrames.set(sessionKey, {
			sampleIndex: frame.sampleIndex ?? -1,
			timestamp: frame.timestamp,
		});
	}

	private notify(): void {
		for (const listener of this.listeners) {
			listener();
		}
	}

	attach(source: {
		getTimelineVideos(): Array<{
			mediaId: string;
			source: MediaSource;
			instanceKey?: string;
		}>;
		subscribe(cb: () => void): () => void;
	}): void {
		this.sourceUnsub?.();
		const reconcile = () => {
			this.retainOnly(source.getTimelineVideos());
		};
		this.sourceUnsub = source.subscribe(reconcile);
		reconcile();
	}

	getFrameAt(request: {
		mediaId: string;
		source: MediaSource;
		time: number;
		instanceKey?: string;
		analysisLuma?: boolean;
	}): Promise<CachedFrame | null> {
		if (this.sessionsSuspended) return Promise.resolve(null);
		return this.trackSessionRead(this.readFrameAt(request));
	}

	private async readFrameAt(
		{
			mediaId,
			source,
			time,
			instanceKey,
			analysisLuma,
		}: {
			mediaId: string;
			source: MediaSource;
			time: number;
			instanceKey?: string;
			analysisLuma?: boolean;
		},
		waitForFrame = false,
	): Promise<CachedFrame | null> {
		const sessionKey = this.resolveSessionKey(mediaId, instanceKey);
		await this.ensureOpen({ mediaId: sessionKey, source });
		const info = this.opened.get(sessionKey);
		if (!info) return null;
		const framePolicy = nativeFramePolicy({ time, frameRate: info.frameRate });
		if (!framePolicy) return null;
		const nativeTime = framePolicy.quantizedTimeSeconds;

		if (this.platform === "windows") {
			const refresh = await this.updateAnalysisLuma(
				sessionKey,
				info,
				analysisLuma,
			);
			if (this.opened.get(sessionKey) !== info) return null;
			if (this.playbackActive && !this.scrubbing && !waitForFrame) {
				// Realtime preparation consumes the held resource without awaiting
				// a cold/newer decode. One pending request per owner keeps native
				// work bounded; its completion invalidates the next preview frame.
				this.getWindowsFrameAtSync({ sessionKey, info, time, nativeTime });
				return this.frameCache.get(sessionKey) ?? null;
			}
			if (
				refresh &&
				this.frameCache.get(sessionKey)?.kind === "native-texture"
			) {
				await this.pendingDecodes.get(sessionKey);
				if (this.opened.get(sessionKey) !== info) return null;
				// A paused frame can predate the mode change. Republish its
				// exact PTS with the new luma demand before using it again.
				this.getWindowsFrameAtSync({
					sessionKey,
					info,
					time,
					nativeTime,
					refreshLuma: true,
				});
				await this.pendingDecodes.get(sessionKey);
			}
			// The sync path serves the preview canvas, which must never block.
			// Async callers (export) need the requested frame: returning the
			// previous one silently duplicates output frames and starves the
			// decoder into skipping samples.
			for (let attempt = 0; attempt < 2; attempt++) {
				this.getWindowsFrameAtSync({
					sessionKey,
					info,
					time,
					nativeTime,
				});
				const pending = this.pendingDecodes.get(sessionKey);
				if (pending) await pending;
				const decoded = this.frameCache.get(sessionKey);
				if (
					decoded &&
					this.isFrameValid({ frame: decoded, time, info }) &&
					this.opened.get(sessionKey) === info
				) {
					return decoded;
				}
			}
			const last = this.frameCache.get(sessionKey);
			return last && this.opened.get(sessionKey) === info ? last : null;
		}
		const cached = this.frameCache.get(sessionKey);
		const rearId = this.pairedTracks.get(sessionKey);
		const rearInfo = rearId ? (this.opened.get(rearId) ?? info) : null;
		const cachedRear = this.rearFrameCache.get(sessionKey);
		const hasValidRear =
			!rearId ||
			(rearInfo !== null &&
				cachedRear !== undefined &&
				this.isFrameValid({ frame: cachedRear, time, info: rearInfo }));
		if (
			cached &&
			this.isFrameValid({ frame: cached, time, info }) &&
			hasValidRear
		) {
			return cached;
		}

		const primaryDecode = this.invoke("native-codec", "media_decode_frame", {
			mediaId: info.nativeMediaId,
			timeSecs: nativeTime,
		});
		const rearDecode = rearInfo
			? this.invoke("native-codec", "media_decode_frame", {
					mediaId: rearInfo.nativeMediaId,
					timeSecs: nativeTime,
				})
			: null;
		const [primaryDecoded, rearDecoded] = rearDecode
			? await Promise.all([primaryDecode, rearDecode])
			: [await primaryDecode, null];
		if (
			!this.isCurrentSession(sessionKey, info.generation) ||
			this.opened.get(sessionKey) !== info
		) {
			return null;
		}

		const rearFrame =
			rearId && rearInfo && rearDecoded
				? this.buildFrame({
						info: rearInfo,
						decoded: rearDecoded,
					})
				: null;
		const frame = this.buildFrame({
			info,
			decoded: primaryDecoded,
			pairedRear: rearFrame,
		});
		this.commitDecodedPrimary(sessionKey, frame);
		if (rearFrame) {
			this.rearFrameCache.set(sessionKey, rearFrame);
		}
		this.notify();
		return frame;
	}

	private async updateAnalysisLuma(
		sessionKey: string,
		info: OpenedMedia,
		enabled: boolean | undefined,
	): Promise<boolean> {
		if (enabled === undefined) return false;
		const previous = this.analysisLuma.get(info);
		if (previous?.enabled === enabled || (!previous && !enabled)) {
			await previous?.ready;
			return false;
		}
		const rearKey = this.pairedTracks.get(sessionKey);
		const rear = rearKey ? this.opened.get(rearKey) : undefined;
		if (!rear) return false;
		const mediaIds = [info.nativeMediaId, rear.nativeMediaId];
		const ready = Promise.resolve(previous?.ready).then(async () => {
			if (this.opened.get(sessionKey) !== info) return false;
			if (enabled) {
				for (const id of mediaIds) this.lumaOwners.add(id);
			}
			const ok = await this.setAnalysisLuma(mediaIds, enabled).catch(
				() => false,
			);
			if (ok && !enabled) {
				for (const id of mediaIds) this.lumaOwners.delete(id);
			}
			return ok;
		});
		const request = { enabled, ready };
		this.analysisLuma.set(info, request);
		const ok = await ready;
		if (!ok && this.analysisLuma.get(info) === request) {
			// Retry enable after GPU startup. A failed disable still owns demand.
			if (previous?.enabled) this.analysisLuma.set(info, previous);
			else this.analysisLuma.delete(info);
		}
		return ok && enabled && this.analysisLuma.get(info) === request;
	}

	private syncPrefetchedHead(sessionKey: string): void {
		const head = this.decodedQueues.get(sessionKey)?.[0];
		if (head) this.prefetchedFrames.set(sessionKey, head);
		else this.prefetchedFrames.delete(sessionKey);
	}

	private playbackFrameIdentity(frame: CachedFrame): string {
		return `${frame.sampleIndex}:${frame.timestamp}:${frame.textureId}`;
	}

	private pumpNativeDecodeQueue(sessionKey: string, info: OpenedMedia): void {
		if (
			this.platform !== "windows" ||
			!this.playbackActive ||
			this.scrubbing ||
			this.sessionsSuspended ||
			this.opened.get(sessionKey) !== info ||
			this.soughtOwners.has(sessionKey) ||
			this.pendingDecodes.has(sessionKey)
		)
			return;
		const queue =
			this.decodedQueues.get(sessionKey) ??
			new PlaybackScheduler<CachedFrame>();
		const trackCount = this.pairedTracks.has(sessionKey) ? 2 : 1;
		// Account for the optional R8/R16Float plane using the larger format.
		const bytesPerPixel = this.analysisLuma.get(info)?.enabled ? 6 : 4;
		const bytesPerPair = info.width * info.height * bytesPerPixel * trackCount;
		const budgetOwner = `${this.cacheIdentity}:${sessionKey}`;
		const depth = nativePlaybackQueueDepth(budgetOwner, bytesPerPair);
		this.playbackQueueDepths.set(sessionKey, depth);
		if (queue.length >= depth) return;
		const tail = queue.at(-1) ?? this.frameCache.get(sessionKey);
		if (!tail) return;
		const identity = this.playbackFrameIdentity(tail);
		const seeds = this.playbackSeeds.get(sessionKey) ?? new Set<string>();
		if (!seeds.has(identity)) {
			if (this.playbackSeedsInFlight.has(sessionKey)) return;
			this.playbackSeedsInFlight.add(sessionKey);
			const revision = this.playbackRevision;
			let seedPromise: Promise<void>;
			seedPromise = this.publishPlaybackPair(tail, info)
				.then(() => {
					if (revision !== this.playbackRevision) return;
					seeds.add(identity);
					this.playbackSeeds.set(sessionKey, seeds);
					this.pumpNativeDecodeQueue(sessionKey, info);
				})
				.catch((error) => {
					console.error(
						`[NativeVideoCache] playback seed publish failed: ${error}`,
					);
				})
				.finally(() => {
					this.playbackSeedsInFlight.delete(sessionKey);
					if (this.playbackSeedPromises.get(sessionKey) === seedPromise)
						this.playbackSeedPromises.delete(sessionKey);
				});
			this.playbackSeedPromises.set(sessionKey, seedPromise);
			return;
		}
		const nextTime = tail.timestamp + tail.duration;
		if (nextTime >= info.durationSeconds - 1e-6) return;
		this.getWindowsFrameAtSync({
			sessionKey,
			info,
			time: nextTime,
			nativeTime: nextTime,
			prefetch: true,
		});
	}

	private getWindowsFrameAtSync({
		sessionKey,
		info,
		time,
		nativeTime,
		prefetch = false,
		refreshLuma = false,
	}: {
		sessionKey: string;
		info: OpenedMedia;
		time: number;
		nativeTime: number;
		prefetch?: boolean;
		refreshLuma?: boolean;
	}): CachedFrame | null {
		// A completed frame becomes visible synchronously, while the independent
		// decode pump keeps up to three later stereo outputs buffered. Queue
		// consumption is render-demand driven; queue production never is.
		const queue =
			this.decodedQueues.get(sessionKey) ??
			new PlaybackScheduler<CachedFrame>();
		if (!refreshLuma && !prefetch && queue.length) {
			let selected = -1;
			for (let index = 0; index < queue.length; index++) {
				if (this.isFrameValid({ frame: queue[index], time, info })) {
					selected = index;
					break;
				}
			}
			if (selected < 0) {
				const tail = queue[queue.length - 1];
				const policy = nativeFramePolicy({
					time,
					frameRate: info.frameRate,
					cachedFrameTimestampSeconds: tail.timestamp,
					cachedFrameDurationSeconds: tail.duration,
				});
				if (policy && !policy.valid && time >= tail.timestamp)
					selected = queue.length - 1;
			}
			if (selected >= 0) {
				const skipped = queue.splice(0, selected);
				const next = queue.shift();
				if (next) {
					this.frameCache.set(sessionKey, next);
					this.commitDecodedPrimary(sessionKey, next);
					if (next.pairedRear)
						this.rearFrameCache.set(sessionKey, next.pairedRear as CachedFrame);
					const tail = queue.at(-1) ?? next;
					this.playbackSeeds.set(
						sessionKey,
						new Set([this.playbackFrameIdentity(tail)]),
					);
					if (skipped.length)
						void Promise.all(
							skipped.flatMap((frame) =>
								[frame, frame.pairedRear].flatMap((picture) =>
									picture?.kind === "native-texture"
										? [this.releaseNativeTexture(picture.textureId, true)]
										: [],
								),
							),
						);
				}
			}
			this.syncPrefetchedHead(sessionKey);
			this.pumpNativeDecodeQueue(sessionKey, info);
		}
		const cached = this.frameCache.get(sessionKey);
		if (
			!refreshLuma &&
			cached &&
			this.isFrameValid({ frame: cached, time, info })
		) {
			if (!prefetch) this.pumpNativeDecodeQueue(sessionKey, info);
			return cached;
		}
		if (!this.pendingDecodes.has(sessionKey)) {
			const generation = info.generation;
			const rearId = this.pairedTracks.get(sessionKey);
			const rearInfo = rearId ? this.opened.get(rearId) : undefined;
			const seekRevision = this.seekRevision;
			const playbackRevision = this.playbackRevision;
			// Playback consumes the next output from each decoder. A slower eye
			// retains its pending request while the other result waits, just as
			// WebCodecs stages two outputs before committing one pair.
			const demand = this.playbackSchedule.decodeDemand({
				sought: this.soughtOwners.has(sessionKey),
			});
			const sequential =
				!refreshLuma && demand.sequential && cached !== undefined;
			const exact = refreshLuma || demand.exact;
			const decode = async (
				media: OpenedMedia,
				decodeTime = nativeTime,
			): Promise<NativeDecodedFrameResponse | null> => {
				const deadline = performance.now() + 5000;
				while (
					seekRevision === this.seekRevision &&
					(!prefetch || playbackRevision === this.playbackRevision) &&
					this.opened.get(sessionKey) === info
				) {
					try {
						return await this.invoke("native-codec", "media_decode_frame", {
							mediaId: media.nativeMediaId,
							timeSecs: decodeTime,
							exact,
							sequential,
						});
					} catch (error) {
						if (
							(!exact && !sequential) ||
							!String(error).includes("native-frame-pending:") ||
							performance.now() >= deadline
						)
							throw error;
						await new Promise<void>((resolve) => setTimeout(resolve, 1));
					}
				}
				return null;
			};
			const decodePair = (decodeTime: number) => {
				const primaryDecode = decode(info, decodeTime);
				const rearDecode = rearInfo ? decode(rearInfo, decodeTime) : null;
				return rearDecode
					? Promise.allSettled([primaryDecode, rearDecode]).then(
							async ([front, rear]) => {
								if (front.status === "fulfilled" && rear.status === "fulfilled")
									return [front.value, rear.value] as const;
								// A rejected eye cannot abandon the other eye's publication
								// or let the per-owner gate drain before it settles.
								await Promise.all(
									[front, rear].flatMap((result) =>
										result.status === "fulfilled" && result.value
											? [
													this.releaseNativeTexture(
														result.value.textureId,
														true,
													),
												]
											: [],
									),
								);
								throw front.status === "rejected"
									? front.reason
									: rear.status === "rejected"
										? rear.reason
										: new Error("native pair decode failed");
							},
						)
					: primaryDecode.then((primary) => [primary, null] as const);
			};
			let promise: Promise<void>;
			let produced = false;
			let failed = false;
			let ahead: ReturnType<typeof decodePair> | undefined;
			const retirePair = async (
				pictures: Awaited<ReturnType<typeof decodePair>>,
			) => {
				const results = await Promise.allSettled(
					pictures.flatMap((picture) =>
						picture ? [this.releaseNativeTexture(picture.textureId, true)] : [],
					),
				);
				const failures = results.flatMap((result) =>
					result.status === "rejected" ? [result.reason] : [],
				);
				if (failures.length)
					throw new AggregateError(
						failures,
						"native decode-ahead retirement failed",
					);
			};
			const publishPair = async ([primaryDecoded, rearDecoded]: Awaited<
				ReturnType<typeof decodePair>
			>): Promise<void> => {
				if (
					seekRevision !== this.seekRevision ||
					(prefetch && playbackRevision !== this.playbackRevision)
				) {
					// Retire this cancelled request's publication before another
					// decode can reuse its slot. Keep the per-owner pending gate
					// until retirement finishes, as Public does for staged work.
					await retirePair([primaryDecoded, rearDecoded]);
					return;
				}
				if (
					!primaryDecoded ||
					this.pendingDecodes.get(sessionKey) !== promise ||
					!this.isCurrentSession(sessionKey, generation) ||
					this.opened.get(sessionKey) !== info
				) {
					await retirePair([primaryDecoded, rearDecoded]);
					return;
				}
				// Camera tracks are frame-locked. Pair by request/output order;
				// never seek, compare PTS or discard one eye to catch the other.
				const rearFrame =
					rearInfo && rearDecoded
						? this.buildFrame({
								info: rearInfo,
								decoded: rearDecoded,
							})
						: null;
				const frame = this.buildFrame({
					info,
					decoded: primaryDecoded,
					pairedRear: rearFrame,
				});
				if (prefetch) {
					if (
						seekRevision !== this.seekRevision ||
						playbackRevision !== this.playbackRevision
					) {
						await retirePair([primaryDecoded, rearDecoded]);
						return;
					}
					// Submit conversion before requesting the next ordinal, but hide
					// its IPC response latency behind one successor decode. The native
					// decoder still enforces submission/fence backpressure. Reserve
					// both the publishing pair and successor in the existing FIFO cap.
					try {
						const publication = this.publishPlaybackPair(frame, info);
						const queue =
							this.decodedQueues.get(sessionKey) ??
							new PlaybackScheduler<CachedFrame>();
						const tail = queue.at(-1) ?? this.frameCache.get(sessionKey);
						const nextTime = frame.timestamp + frame.duration;
						if (
							sequential &&
							frame.sampleIndex !== tail?.sampleIndex &&
							queue.length + 2 <=
								(this.playbackQueueDepths.get(sessionKey) ?? 1) &&
							nextTime < info.durationSeconds - 1e-6
						) {
							ahead = decodePair(nextTime);
							// Observe failure immediately; the owner below still drains it.
							void ahead.catch(() => {});
						}
						await publication;
					} catch (error) {
						await retirePair([primaryDecoded, rearDecoded]);
						throw error;
					}
					if (
						seekRevision !== this.seekRevision ||
						playbackRevision !== this.playbackRevision ||
						this.pendingDecodes.get(sessionKey) !== promise ||
						!this.isCurrentSession(sessionKey, generation) ||
						this.opened.get(sessionKey) !== info
					) {
						await retirePair([primaryDecoded, rearDecoded]);
						return;
					}
					this.playbackSeeds.set(
						sessionKey,
						new Set([this.playbackFrameIdentity(frame)]),
					);
					const queue =
						this.decodedQueues.get(sessionKey) ??
						new PlaybackScheduler<CachedFrame>();
					const tail = queue.at(-1) ?? this.frameCache.get(sessionKey);
					if (
						sequential
							? frame.sampleIndex !== tail?.sampleIndex
							: frame.timestamp > (tail?.timestamp ?? -1)
					) {
						const admission = queue.enqueueBounded(
							frame,
							this.playbackQueueDepths.get(sessionKey) ?? 1,
							"reject",
						);
						if (admission.accepted) {
							this.recordDecodedPrimary(sessionKey, frame);
							produced = true;
						} else {
							await retirePair([primaryDecoded, rearDecoded]);
							return;
						}
						this.decodedQueues.set(sessionKey, queue);
						this.syncPrefetchedHead(sessionKey);
					} else {
						// An unadvanced response can still own a new publication.
						// Discard it under the pending owner gate, preserving the
						// held image. Otherwise its unconsumed fence can stall all
						// later decode requests after the preview deduplicates it.
						const held = this.frameCache.get(sessionKey);
						const heldRearId =
							held?.pairedRear?.kind === "native-texture"
								? held.pairedRear.textureId
								: undefined;
						await Promise.all(
							[frame, rearFrame].flatMap((picture) =>
								picture &&
								picture.textureId !== held?.textureId &&
								picture.textureId !== heldRearId
									? [this.releaseNativeTexture(picture.textureId)]
									: [],
							),
						);
						return;
					}
				} else {
					this.commitDecodedPrimary(sessionKey, frame);
					if (this.isFrameValid({ frame, time, info }))
						this.soughtOwners.delete(sessionKey);
					if (rearFrame) this.rearFrameCache.set(sessionKey, rearFrame);
				}
				if (shouldPublishNativeFrame(this.playbackActive, this.scrubbing)) {
					this.notify();
				}
			};
			promise = decodePair(nativeTime)
				.then(async (pair) => {
					await publishPair(pair);
					while (ahead) {
						const next = ahead;
						ahead = undefined;
						await publishPair(await next);
					}
				})
				.finally(async () => {
					// A failed/cancelled publication must drain its already-started
					// successor before another seek or session close reuses the owner.
					if (ahead) await retirePair(await ahead);
				})
				.catch((err) => {
					failed = true;
					if (
						this.pendingDecodes.get(sessionKey) === promise &&
						this.isCurrentSession(sessionKey, generation)
					) {
						console.error(
							`[NativeVideoCache] decode failed for ${sessionKey}:`,
							err,
						);
					}
				})
				.finally(() => {
					if (this.pendingDecodes.get(sessionKey) === promise) {
						this.pendingDecodes.delete(sessionKey);
					}
					if (prefetch) {
						this.syncPrefetchedHead(sessionKey);
						if (produced && !failed)
							queueMicrotask(() =>
								this.pumpNativeDecodeQueue(sessionKey, info),
							);
					} else if (this.playbackActive) {
						queueMicrotask(() => this.pumpNativeDecodeQueue(sessionKey, info));
					}
					if (!this.playbackActive) this.notify();
				});
			this.pendingDecodes.set(sessionKey, promise);
		}
		return cached ?? null;
	}

	/** Ordered capture consumes the same bounded output queue as preview. */
	async getNextNativePreviewPair(
		mediaId: string,
		instanceKey: string,
		frontPtsUs: number,
		orderedPlayback?: AbortSignal,
	): Promise<{ front: DecodedFrame; rear: DecodedFrame } | undefined> {
		if (
			this.platform !== "windows" ||
			!this.playbackActive ||
			this.scrubbing ||
			orderedPlayback?.aborted
		)
			return;
		const key = this.resolveSessionKey(mediaId, instanceKey);
		const from = this.frameCache.get(key);
		const info = this.opened.get(key);
		if (
			!from ||
			!info ||
			!this.pairedTracks.has(key) ||
			Math.round(from.timestamp * 1_000_000) !== frontPtsUs ||
			this.soughtOwners.has(key)
		)
			return;
		await this.playbackSeedPromises.get(key);
		if (orderedPlayback)
			this.orderedPairs.set(key, { from, signal: orderedPlayback });
		const revision = this.seekRevision;
		if (
			!this.decodedQueues.get(key)?.length &&
			!this.pendingDecodes.has(key) &&
			!this.playbackSeedPromises.has(key)
		)
			this.getWindowsFrameAtSync({
				sessionKey: key,
				info,
				time: from.timestamp + from.duration,
				nativeTime: from.timestamp + from.duration,
				prefetch: true,
			});
		// A ready head is consumable even while its successor is decoding.
		// Waiting for the whole owner drain would restore a batch barrier.
		if (!this.decodedQueues.get(key)?.length) {
			let unsubscribe = () => {};
			const ready = new Promise<void>((resolve) => {
				unsubscribe = this.subscribe(() => {
					if (this.decodedQueues.get(key)?.length) resolve();
				});
			});
			try {
				await Promise.race([this.pendingDecodes.get(key), ready]);
			} finally {
				unsubscribe();
			}
		}
		if (
			revision !== this.seekRevision ||
			orderedPlayback?.aborted ||
			this.frameCache.get(key) !== from
		)
			return;
		const next = this.decodedQueues.get(key)?.[0];
		if (next?.pairedRear) return { front: next, rear: next.pairedRear };
	}

	getNativePreviewClock(
		mediaId: string,
		instanceKey?: string,
	): NativePreviewClock | null {
		const key = this.resolveSessionKey(mediaId, instanceKey);
		const ordered = this.orderedPairs.get(key);
		const frame = this.frameCache.get(key);
		const info = this.opened.get(key);
		if (
			!this.playbackActive ||
			this.scrubbing ||
			!ordered ||
			ordered.signal.aborted ||
			!frame ||
			!info
		)
			return null;
		const queued = this.decodedQueues.get(key) ?? [];
		const tail = queued.at(-1) ?? frame;
		const boundary = tail.timestamp + tail.duration;
		return {
			heldSeconds: frame.timestamp,
			readySeconds: boundary,
			sourceEnded: boundary >= info.durationSeconds - 1e-6,
		};
	}

	getCurrentFrame(mediaId: string, instanceKey?: string): CachedFrame | null {
		// The front-source read MUST resolve the same session the write path
		// used; reading the bare mediaId returned whatever session last wrote
		// that key (usually another surface's), which aliases two surfaces onto
		// one mutable native texture.
		return (
			this.frameCache.get(this.resolveSessionKey(mediaId, instanceKey)) ?? null
		);
	}

	async warmUp({
		mediaId,
		source,
		time = 0,
		instanceKey,
		analysisLuma,
	}: {
		mediaId: string;
		source: MediaSource;
		time?: number;
		instanceKey?: string;
		analysisLuma?: boolean;
	}): Promise<boolean> {
		const frame = await this.trackSessionRead(
			this.readFrameAt(
				{ mediaId, source, time, instanceKey, analysisLuma },
				true,
			),
		);
		const sessionKey = this.resolveSessionKey(mediaId, instanceKey);
		const info = this.opened.get(sessionKey);
		return !!(
			frame &&
			info &&
			this.frameCache.get(sessionKey) === frame &&
			this.isFrameValid({ frame, time, info })
		);
	}

	getExactFrameAt(request: {
		mediaId: string;
		source: MediaSource;
		time: number;
		videoTrack?: 0 | 1;
		instanceKey?: string;
	}): Promise<DecodedFrame | null> {
		if (this.sessionsSuspended) return Promise.resolve(null);
		return this.trackSessionRead(this.readExactFrameAt(request));
	}

	private async readExactFrameAt({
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
	}): Promise<DecodedFrame | null> {
		// Exact capture (cover/snapshot/export) must never seek the timeline's
		// decoder: it resolves its own session from the instance key the surface
		// prepared with.
		const sessionKey = this.resolveSessionKey(mediaId, instanceKey);
		await this.ensureOpen({ mediaId: sessionKey, source });
		const info = this.opened.get(sessionKey);
		if (!info) return null;
		const rearId = this.pairedTracks.get(sessionKey);
		const rearInfo = rearId ? this.opened.get(rearId) : undefined;
		const framePolicy = nativeFramePolicy({ time, frameRate: info.frameRate });
		if (!framePolicy) return null;
		const nativeTime = framePolicy.quantizedTimeSeconds;
		const generation = info.generation;
		// Thumbnails come from the same owned session at one quantised tick. The
		// provider asks for the rear through this same owner key, so the pair must
		// be published together — a front-only write would leave the scoped rear
		// permanently null (Adaptive skipped, Direct unstitched).
		const thumbnail = async (
			target: OpenedMedia,
		): Promise<DecodedFrame | null> => {
			const bytes = await this.invoke("native-codec", "media_thumbnail", {
				mediaId: target.nativeMediaId,
				timeSecs: nativeTime,
			});
			if (!this.isCurrentSession(sessionKey, generation)) return null;
			const canvas = document.createElement("canvas");
			const painted = paintNativeThumbnail(bytes, canvas);
			if (!painted) return null;
			// Dimensions are the decoded sample's own: representative geometry for
			// the provider, never the asset's nominal size.
			return {
				kind: "external",
				source: canvas,
				width: painted.width,
				height: painted.height,
				timestamp: painted.timestampSecs,
			};
		};
		const [frontResult, rearResult] = await Promise.allSettled([
			thumbnail(info),
			rearInfo ? thumbnail(rearInfo) : Promise.resolve(null),
		]);
		const front = frontResult.status === "fulfilled" ? frontResult.value : null;
		const rear = rearResult.status === "fulfilled" ? rearResult.value : null;
		if (rearResult.status === "rejected") {
			console.warn(
				`[NativeVideoCache] exact rear thumbnail failed for ${sessionKey}:`,
				rearResult.reason,
			);
		}
		if (!front) return null;
		// Exact scene preparation consumes one atomic decoded sample, matching
		// realtime playback without a second lookup into the mutable rear cache.
		const sample: DecodedFrame = rear ? { ...front, pairedRear: rear } : front;
		// Publish the pair synchronously: no reader observes a front from this
		// tick beside a rear from the previous one, and a failed rear decode
		// withdraws the old rear instead of resurrecting it.
		this.frameCache.set(sessionKey, sample as CachedFrame);
		if (rear) this.rearFrameCache.set(sessionKey, rear as CachedFrame);
		else this.rearFrameCache.delete(sessionKey);
		if (videoTrack === 1) return rear;
		return sample;
	}

	clearVideo({ mediaId }: { mediaId: string }): void {
		const prefix = `${mediaId}::`;
		const toClear = new Set<string>();
		toClear.add(mediaId);
		for (const key of this.opened.keys()) {
			if (key === mediaId || key.startsWith(prefix)) toClear.add(key);
		}
		for (const key of this.sessionGenerations.keys()) {
			if (key === mediaId || key.startsWith(prefix)) toClear.add(key);
		}
		for (const key of toClear) {
			this.clearSingleSession(key);
		}
	}

	private clearSingleSession(key: string): Promise<void> {
		this.nextSessionGeneration(key);
		const info = this.opened.get(key);
		const rearId = this.pairedTracks.get(key);
		const rearInfo = rearId ? this.opened.get(rearId) : undefined;
		if (rearId) {
			// Retired paired keys must remain in the generation ledger so release
			// invalidates them even after their opened record has been removed.
			this.nextSessionGeneration(rearId);
			this.opened.delete(rearId);
			this.frameCache.delete(rearId);
			this.pairedTracks.delete(key);
		}
		this.rearFrameCache.delete(key);
		this.opened.delete(key);
		this.openPromises.delete(key);
		this.frameCache.delete(key);
		this.soughtOwners.delete(key);
		this.orderedPairs.delete(key);
		this.prefetchedFrames.delete(key);
		this.playbackSeeds.delete(key);
		this.playbackSeedsInFlight.delete(key);
		this.playbackSeedPromises.delete(key);
		this.lastDecodedFrames.delete(key);
		this.playbackQueueDepths.delete(key);
		nativePlaybackOwners.delete(`${this.cacheIdentity}:${key}`);
		const queued = this.decodedQueues.get(key) ?? [];
		this.decodedQueues.delete(key);
		const pendingDecode = this.pendingDecodes.get(key);
		this.pendingDecodes.delete(key);
		const closes: Promise<void>[] = [];
		const retireQueued = Promise.resolve(pendingDecode).then(async () => {
			const ids = new Set<string>();
			for (const frame of queued)
				for (const picture of [frame, frame.pairedRear])
					if (picture?.kind === "native-texture") ids.add(picture.textureId);
			await Promise.all(
				[...ids].map((id) => this.releaseNativeTexture(id, true)),
			);
		});
		if (rearInfo && rearInfo.nativeMediaId !== info?.nativeMediaId)
			closes.push(
				retireQueued.then(() =>
					this.closeNativeSession(rearInfo.nativeMediaId),
				),
			);
		if (info)
			closes.push(
				retireQueued.then(() => this.closeNativeSession(info.nativeMediaId)),
			);
		return Promise.all([...closes, retireQueued]).then(() => undefined);
	}

	setCanvas2dPreviewActive(_active: boolean): void {}

	setPlaybackActive(active: boolean): void {
		if (this.playbackActive && !active) {
			this.playbackSchedule.setPlaybackActive(false);
			for (const [owner, frames] of this.decodedQueues) {
				const pending = this.pendingDecodes.get(owner);
				const ids = new Set<string>();
				for (const frame of frames)
					for (const picture of [frame, frame.pairedRear])
						if (picture?.kind === "native-texture") ids.add(picture.textureId);
				void Promise.resolve(pending).then(() =>
					Promise.all(
						[...ids].map((id) => this.releaseNativeTexture(id, true)),
					),
				);
			}
			this.decodedQueues.clear();
			this.prefetchedFrames.clear();
			this.playbackSeeds.clear();
			this.playbackSeedPromises.clear();
			for (const [owner, frame] of this.frameCache)
				this.playbackSeeds.set(
					owner,
					new Set([this.playbackFrameIdentity(frame)]),
				);
			for (const owner of this.playbackQueueDepths.keys())
				nativePlaybackOwners.delete(`${this.cacheIdentity}:${owner}`);
			this.playbackQueueDepths.clear();
		}
		this.playbackSchedule.setPlaybackActive(active);
	}

	setScrubbing(active: boolean): void {
		this.playbackSchedule.setScrubbing(active);
	}

	/** Invalidate staged publications before a discontinuous timeline seek. */
	cancelPendingSeeks(): void {
		this.playbackSchedule.invalidateSeek();
		this.orderedPairs.clear();
		this.lastDecodedFrames.clear();
		for (const owner of this.opened.keys()) this.soughtOwners.add(owner);
		for (const [owner, frames] of this.decodedQueues) {
			const previous = this.pendingDecodes.get(owner);
			let retirement: Promise<void>;
			retirement = Promise.resolve(previous)
				.then(async () => {
					const ids = new Set<string>();
					for (const frame of frames)
						for (const picture of [frame, frame.pairedRear])
							if (picture?.kind === "native-texture")
								ids.add(picture.textureId);
					const results = await Promise.allSettled(
						[...ids].map((id) => this.releaseNativeTexture(id, true)),
					);
					const failures = results.flatMap((result) =>
						result.status === "rejected" ? [result.reason] : [],
					);
					if (failures.length)
						throw new AggregateError(
							failures,
							"native stereo lookahead retirement failed",
						);
				})
				.then(() => undefined)
				.finally(() => {
					if (this.pendingDecodes.get(owner) === retirement)
						this.pendingDecodes.delete(owner);
					this.notify();
				});
			this.pendingDecodes.set(owner, retirement);
		}
		this.decodedQueues.clear();
		this.prefetchedFrames.clear();
		this.playbackSeeds.clear();
		this.playbackSeedsInFlight.clear();
		this.playbackSeedPromises.clear();
	}

	hasPendingSeek(): boolean {
		return hasBlockingNativeSeek(this.pendingDecodes.size);
	}

	hasSecondaryTrack(mediaId: string, instanceKey?: string): boolean {
		return this.pairedTracks.has(this.resolveSessionKey(mediaId, instanceKey));
	}

	getHeldFrameSourceSeconds(
		mediaId: string,
		instanceKey?: string,
	): number | null {
		const key = this.resolveSessionKey(mediaId, instanceKey);
		const queue = this.decodedQueues.get(key);
		const frame = queue?.at(-1) ?? this.frameCache.get(key),
			info = this.opened.get(key);
		if (!frame || !info) return null;
		return (
			nativeFramePolicy({
				time: frame.timestamp,
				frameRate: info.frameRate,
				cachedFrameTimestampSeconds: frame.timestamp,
				cachedFrameDurationSeconds: frame.duration,
			})?.coverageEndSeconds ?? null
		);
	}

	/** Only this owner's held or one-picture lookahead can exhaust its source. */
	isPipelineEos(mediaId: string, instanceKey?: string): boolean {
		const info = this.opened.get(this.resolveSessionKey(mediaId, instanceKey));
		const coverageEnd = this.getHeldFrameSourceSeconds(mediaId, instanceKey);
		return (
			!!info &&
			Number.isFinite(info.durationSeconds) &&
			info.durationSeconds > 0 &&
			coverageEnd !== null &&
			coverageEnd >= info.durationSeconds - 1e-6
		);
	}

	getDualFrameAtSync({
		mediaId,
		time,
		instanceKey,
	}: {
		mediaId: string;
		time: number;
		instanceKey?: string;
	}): CachedFrame | null {
		const sessionKey = this.resolveSessionKey(mediaId, instanceKey);
		// A rear pair belongs to the session that decoded the front sample. The
		// old bare-mediaId fallback only ever fired for a scoped (surface-owned)
		// key and handed it another owner's rear, so it would reintroduce exactly
		// the alias this key exists to prevent.
		const rear = this.rearFrameCache.get(sessionKey);
		const front = this.frameCache.get(sessionKey);
		const info = this.opened.get(sessionKey);
		return rear &&
			front &&
			info &&
			this.isFrameValid({ frame: front, time, info })
			? rear
			: null;
	}

	/**
	 * Keep exactly the sessions the timeline still owns. A surface-owned decode
	 * session (`${mediaId}::${owner}|${occurrence}`) is retained through the
	 * occurrence it decodes, so a capture surface's session lives exactly as long
	 * as that clip is on the timeline.
	 */
	retainOnly(
		targets: readonly { mediaId: string; instanceKey?: string }[],
	): void {
		const retained = new Set<string>();
		for (const target of targets) {
			retained.add(target.mediaId);
			retained.add(this.resolveSessionKey(target.mediaId, target.instanceKey));
		}
		// A paired rear session is owned by the primary session that opened it.
		for (const key of [...retained]) {
			const rearId = this.pairedTracks.get(key);
			if (rearId) retained.add(rearId);
		}
		for (const sessionKey of new Set([
			...this.opened.keys(),
			...this.openPromises.keys(),
		])) {
			if (!this.isRetainedSession(sessionKey, retained)) {
				this.clearSingleSession(sessionKey);
			}
		}
	}

	/**
	 * Close every decoder session this surface owns and await the native
	 * `media_close` calls. Surface sessions are retained through their
	 * occurrence, so a one-shot capture (each auto-save cover) would otherwise
	 * leave a decoder pair behind for the clip's whole lifetime.
	 */
	async releaseSourceOwner(owner: string): Promise<void> {
		if (!owner) return;
		const closes: Promise<void>[] = [];
		for (const sessionKey of new Set([
			...this.opened.keys(),
			...this.openPromises.keys(),
		])) {
			const separator = sessionKey.indexOf("::");
			if (separator < 0) continue;
			if (sourceOwnerOfInstanceKey(sessionKey.slice(separator + 2)) !== owner)
				continue;
			closes.push(this.clearSingleSession(sessionKey));
		}
		await Promise.all(closes);
	}

	private isRetainedSession(
		sessionKey: string,
		retained: ReadonlySet<string>,
	): boolean {
		if (retained.has(sessionKey)) return true;
		const separator = sessionKey.indexOf("::");
		if (separator < 0) return false;
		const scoped = sessionKey.slice(separator + 2);
		const occurrence = occurrenceOfSourceInstanceKey(scoped);
		if (occurrence === scoped) return false;
		return retained.has(`${sessionKey.slice(0, separator)}::${occurrence}`);
	}

	/**
	 * Reusable cache clear: closes the current decoder sessions (awaited
	 * internally) but does NOT close the open gate, so the next read opens a
	 * fresh session. Codec-switch teardown uses `releaseAll({ suspend: true })`
	 * through the backend deactivation instead.
	 */
	clearAll(): void {
		void this.releaseAll().catch((error: unknown) => {
			console.warn(
				"[NativeVideoCache] session release failed during clearAll:",
				error,
			);
		});
	}

	/**
	 * Await every in-flight open/decode/thumbnail read and every `media_close`
	 * this cache issued, then close the remaining decoder sessions. New opens
	 * are refused until `resumeSessions`, so a late completion cannot republish
	 * frames for a session the host already closed. Plain releases (`clearAll`)
	 * leave the gate untouched and keep the cache reusable.
	 *
	 * Re-entrant: concurrent callers share the same drain (codec switch
	 * teardown, runtime clearAll and surface disposal can overlap). A
	 * `suspend: true` caller closes the gate immediately, even when it joins a
	 * drain that started without it.
	 */
	async releaseAll({
		suspend = false,
	}: {
		suspend?: boolean;
	} = {}): Promise<void> {
		if (suspend) this.sessionsSuspended = true;
		if (this.releasePromise) return this.releasePromise;
		const release = this.performRelease();
		this.releasePromise = release;
		try {
			await release;
		} finally {
			if (this.releasePromise === release) this.releasePromise = null;
		}
	}

	private async performRelease(): Promise<void> {
		const keys = new Set<string>([
			...this.sessionGenerations.keys(),
			...this.opened.keys(),
			...this.openPromises.keys(),
			...this.pendingDecodes.keys(),
			...this.frameCache.keys(),
			...this.rearFrameCache.keys(),
			...this.decodedQueues.keys(),
			...this.pairedTracks.keys(),
		]);
		// Invalidate before draining: a completion that lands mid-release must
		// not commit a frame or reopen a session the host is about to close.
		for (const key of keys) this.nextSessionGeneration(key);
		const nativeMediaIds = new Set(
			Array.from(this.opened.values(), (info) => info.nativeMediaId),
		);
		const queuedTextureIds = new Set<string>();
		for (const frames of this.decodedQueues.values())
			for (const frame of frames)
				for (const picture of [frame, frame.pairedRear])
					if (picture?.kind === "native-texture")
						queuedTextureIds.add(picture.textureId);
		const inFlight = [
			...Array.from(this.openPromises.values(), (entry) => entry.promise),
			...this.pendingDecodes.values(),
			...this.sessionReads,
		];
		this.opened.clear();
		this.openPromises.clear();
		this.pendingDecodes.clear();
		this.frameCache.clear();
		this.prefetchedFrames.clear();
		this.decodedQueues.clear();
		this.playbackSeeds.clear();
		this.playbackSeedsInFlight.clear();
		this.playbackSeedPromises.clear();
		for (const owner of this.playbackQueueDepths.keys())
			nativePlaybackOwners.delete(`${this.cacheIdentity}:${owner}`);
		this.playbackQueueDepths.clear();
		this.rearFrameCache.clear();
		this.pairedTracks.clear();
		this.soughtOwners.clear();
		this.orderedPairs.clear();

		let probeCloseError: unknown;
		try {
			await retainedProbeRegistry.clear();
		} catch (error) {
			// Keep draining decoder sessions; the error still fails the release.
			probeCloseError = error;
		}
		await Promise.allSettled(inFlight);
		await Promise.allSettled(
			[...queuedTextureIds].map((id) => this.releaseNativeTexture(id, true)),
		);
		for (const nativeMediaId of nativeMediaIds) {
			this.closeNativeSession(nativeMediaId);
		}
		// Opens aborted by the generation bump (and closes already in flight)
		// issue their own `media_close`; drain until the last one settles.
		while (this.closePromises.size > 0) {
			await Promise.allSettled([...this.closePromises]);
		}
		if (probeCloseError) throw probeCloseError;
		this.notify();
	}

	getStats() {
		return {
			totalSinks: this.opened.size,
			activeSinks: this.opened.size,
			cachedFrames: this.frameCache.size,
		};
	}

	private nextSessionGeneration(mediaId: string): number {
		const generation = (this.sessionGenerations.get(mediaId) ?? 0) + 1;
		this.sessionGenerations.set(mediaId, generation);
		return generation;
	}

	private isCurrentSession(mediaId: string, generation: number): boolean {
		return (this.sessionGenerations.get(mediaId) ?? 0) === generation;
	}

	private sourceIdentity(source: MediaSource): string {
		switch (source.kind) {
			case "file": {
				let id = this.fileSourceIds.get(source.file);
				if (id === undefined) {
					id = ++this.nextFileSourceId;
					this.fileSourceIds.set(source.file, id);
				}
				return `file:${id}`;
			}
			case "native-path":
				return `native-path:${source.path}`;
			case "app-container-path":
				return `app-container-path:${source.path}`;
			case "content-uri":
				return `content-uri:${source.capabilityId}:${source.uri}`;
			default:
				return assertNever(source);
		}
	}

	private closeNativeSession(nativeMediaId: string): Promise<void> {
		const close = (async () => {
			let retirementFailure: unknown;
			if (this.platform === "windows") {
				if (this.lumaOwners.delete(nativeMediaId)) {
					await this.setAnalysisLuma([nativeMediaId], false).catch(() => false);
				}
				// Retire publication dependencies and all five preview output slots
				// before destroying the decoder.
				const releases = await Promise.allSettled(
					WINDOWS_PREVIEW_TEXTURE_SLOTS.map((slot) =>
						this.releaseNativeTexture(`video:${nativeMediaId}:${slot}`),
					),
				);
				retirementFailure = releases.find(
					(result) => result.status === "rejected",
				)?.reason;
			}
			await this.invoke("native-codec", "media_close", {
				mediaId: nativeMediaId,
			});
			if (retirementFailure) throw retirementFailure;
		})().then(
			() => undefined,
			(error: unknown) => {
				// A close for a session the host already dropped is benign, but it
				// must not disappear: release waits on every one of these.
				console.warn(
					`[NativeVideoCache] media_close failed for ${nativeMediaId}:`,
					error,
				);
			},
		);
		this.closePromises.add(close);
		void close.then(() => {
			this.closePromises.delete(close);
		});
		return close;
	}

	private commitOpenedMedia({
		mediaId,
		nativeMediaId,
		generation,
		videoInfo,
		sourceIdentity,
	}: {
		mediaId: string;
		nativeMediaId: string;
		generation: number;
		videoInfo: NativeVideoInfo;
		sourceIdentity: string;
	}): boolean {
		if (!this.isCurrentSession(mediaId, generation)) {
			this.closeNativeSession(nativeMediaId);
			return false;
		}
		this.opened.set(mediaId, {
			durationSeconds: videoInfo.durationSecs,
			width: videoInfo.width,
			height: videoInfo.height,
			frameRate: videoInfo.frameRate,
			nativeMediaId,
			generation,
			sourceIdentity,
		});
		this.autoPairIfDualTrack({
			mediaId,
			nativeMediaId,
			generation,
			videoInfo,
			sourceIdentity,
		});
		return true;
	}

	private async ensureOpen({
		mediaId,
		source,
	}: {
		mediaId: string;
		source: MediaSource;
	}): Promise<void> {
		if (this.sessionsSuspended) return;
		const sourceIdentity = this.sourceIdentity(source);
		const opened = this.opened.get(mediaId);
		if (opened) {
			if (opened.sourceIdentity === sourceIdentity) return;
			console.warn(
				`[win-frame] reopen key=${mediaId} old=${opened.sourceIdentity} new=${sourceIdentity}`,
			);
			this.clearVideo({ mediaId });
		}
		const existing = this.openPromises.get(mediaId);
		if (existing?.sourceIdentity === sourceIdentity) {
			await existing.promise;
			return;
		}

		const generation = this.nextSessionGeneration(mediaId);
		const promise = this.doOpen({
			mediaId,
			source,
			sourceIdentity,
			generation,
		});
		this.openPromises.set(mediaId, { generation, sourceIdentity, promise });
		try {
			await promise;
		} finally {
			if (this.openPromises.get(mediaId)?.generation === generation) {
				this.openPromises.delete(mediaId);
			}
		}
	}

	private async doOpen({
		mediaId,
		source,
		generation,
		sourceIdentity,
	}: {
		mediaId: string;
		source: MediaSource;
		generation: number;
		sourceIdentity: string;
	}): Promise<void> {
		// One-time Rust policy initialization at the media-open boundary.
		// Frame/seek paths below stay synchronous and never await wasm.
		await initializeNativeMediaPolicy();
		const baseMediaId = mediaId.split("::")[0];
		const nativeMediaId = `${mediaId}@${generation}`;
		const sourcePath = readNativeSourcePath(source);
		const registryPath =
			this.nativePathRegistry.get(mediaId) ??
			this.nativePathRegistry.get(baseMediaId);
		// Prefer the explicit current source; the registry is only a fallback
		// for older sessions whose container path may still be valid.
		const candidatePaths = [
			...(sourcePath ? [sourcePath] : []),
			...(registryPath && registryPath !== sourcePath ? [registryPath] : []),
		];
		let lastOpenError: unknown;

		// Transfer one retained import probe into this generation when available.
		for (const path of candidatePaths) {
			const claim = retainedProbeRegistry.claim(path);
			if (!claim) continue;
			try {
				const transferred = await this.invoke(
					"native-codec",
					"media_transfer",
					{ oldId: claim.probeId, newId: nativeMediaId },
				);
				if (!transferred) {
					await claim.release();
					continue;
				}
				claim.complete();
				try {
					const videoInfo = await this.invoke(
						"native-codec",
						"media_get_info",
						{ mediaId: nativeMediaId },
					);
					if (
						this.commitOpenedMedia({
							mediaId,
							nativeMediaId,
							generation,
							sourceIdentity,
							videoInfo,
						})
					) {
						this.nativePathRegistry.set(mediaId, path);
						saveNativePathRegistry(this.nativePathRegistry);
					}
					return;
				} catch {
					this.closeNativeSession(nativeMediaId);
				}
			} catch {
				await claim.release();
				this.closeNativeSession(nativeMediaId);
			}
		}

		// Try direct open with each candidate path
		for (const path of candidatePaths) {
			try {
				const videoInfo = await this.invoke("native-codec", "media_open", {
					mediaId: nativeMediaId,
					path,
				});
				if (
					this.commitOpenedMedia({
						mediaId,
						nativeMediaId,
						generation,
						sourceIdentity,
						videoInfo,
					})
				) {
					this.nativePathRegistry.set(mediaId, path);
					this.nativePathRegistry.set(baseMediaId, path);
					saveNativePathRegistry(this.nativePathRegistry);
				}
				return;
			} catch (error) {
				lastOpenError = error;
				// Path invalid (stale container UUID etc.) — try next candidate.
			}
		}

		// Browser File sources have no native path, so materialize their bytes.
		if (source.kind === "file") {
			const filePath = await writeToTemp(source.file);
			const videoInfo = await this.invoke("native-codec", "media_open", {
				mediaId: nativeMediaId,
				path: filePath,
			});
			this.commitOpenedMedia({
				mediaId,
				nativeMediaId,
				generation,
				sourceIdentity,
				videoInfo,
			});
			return;
		}

		throw new Error(describeNativeMediaOpenFailure(source.kind, lastOpenError));
	}

	private autoPairIfDualTrack({
		mediaId,
		nativeMediaId,
		generation,
		sourceIdentity,
		videoInfo,
	}: {
		mediaId: string;
		nativeMediaId: string;
		generation: number;
		sourceIdentity: string;
		videoInfo: NativeVideoInfo;
	}): void {
		if (videoInfo.videoTrackCount < 2) return;
		const rearId = `${mediaId}:rear`;
		const identity = getNativeTrackIdentity({
			mediaId: rearId,
			nativeMediaId,
			trackCount: videoInfo.videoTrackCount,
			trackIndex: 1,
		});
		if (!identity) return;
		this.opened.set(rearId, {
			durationSeconds: videoInfo.durationSecs,
			width: videoInfo.width,
			height: videoInfo.height,
			frameRate: videoInfo.frameRate,
			// The codec session key is host-owned; the selected video track is
			// validated before selecting its decoder instead of treating suffixes as identity.
			nativeMediaId: identity.decoderMediaId,
			generation,
			sourceIdentity,
		});
		this.pairedTracks.set(mediaId, rearId);
	}

	private isFrameValid({
		frame,
		time,
		info,
	}: {
		frame: CachedFrame;
		time: number;
		info: OpenedMedia;
	}): boolean {
		return (
			nativeFramePolicy({
				time,
				frameRate: info.frameRate,
				cachedFrameTimestampSeconds: frame.timestamp,
				cachedFrameDurationSeconds: frame.duration,
			})?.valid ?? false
		);
	}

	private buildFrame({
		info,
		decoded,
		pairedRear,
	}: {
		info: OpenedMedia;
		decoded: NativeDecodedFrameResponse;
		pairedRear?: CachedFrame | null;
	}): CachedFrame {
		const policy = nativeFramePolicy({
			time: decoded.timestampSecs,
			frameRate: info.frameRate,
		});
		if (!policy) throw new Error("Invalid native decoded frame timing");
		// Cache validity and diagnostics describe the returned picture, not the request.
		return {
			kind: "native-texture",
			textureId: decoded.textureId,
			width: info.width,
			height: info.height,
			timestamp: decoded.timestampSecs,
			duration: decoded.durationSecs ?? policy.durationSeconds,
			sampleIndex: decoded.sampleIndex ?? policy.sampleIndex,
			pairedRear,
		};
	}
}

function assertNever(value: never): never {
	throw new Error(`Unsupported media source: ${String(value)}`);
}

function readNativeSourcePath(source: MediaSource): string | null {
	switch (source.kind) {
		case "file":
			return null;
		case "native-path":
			return source.path;
		case "app-container-path":
			return source.path;
		case "content-uri":
			return source.uri;
		default:
			return assertNever(source);
	}
}

export function describeNativeMediaOpenFailure(
	sourceKind: MediaSource["kind"],
	error: unknown,
): string {
	const detail = error instanceof Error ? error.message : String(error);
	return detail
		? `[NativeVideoCache] Cannot open ${sourceKind} media source: ${detail}`
		: `[NativeVideoCache] Cannot open ${sourceKind} media source`;
}

export const videoCache = new NativeVideoCache(
	invokeNative,
	getCurrentPlatform(),
	(id, retainImage) =>
		invokeCommand("gpu_release_texture", { id, retainImage }),
	async (frame, info) => {
		const results = await Promise.allSettled(
			[frame, frame.pairedRear]
				.filter(
					(picture): picture is CachedFrame =>
						picture !== null && picture !== undefined,
				)
				.map((picture) =>
					invokeCommand("gpu_run_program_passes", {
						submission: {
							instanceKey: `native-prefetch:${info.nativeMediaId}`,
							frameIndex: picture.sampleIndex,
							sourceTextureId: picture.textureId,
							sourceWidth: picture.width,
							sourceHeight: picture.height,
							time: picture.timestamp,
							passes: [],
						},
					}),
				),
		);
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length)
			throw new AggregateError(
				failures,
				"native playback pair publication failed",
			);
	},
	(mediaIds, enabled) =>
		invokeCommand<boolean>("gpu_set_analysis_luma", { mediaIds, enabled }),
);
