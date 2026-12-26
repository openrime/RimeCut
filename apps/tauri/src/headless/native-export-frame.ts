import type { DecodedFrame, MediaSource } from "@rimecut/api";
import type {
	ExportJobRequest,
	MediaSourceDescriptor,
	ProjectDocument,
} from "@rimecut/api/headless";
import {
	getNativeTrackIdentity,
	initializeNativeMediaPolicy,
} from "@rimecut/media-telemetry";
import type { InvokeArgs, InvokeOptions } from "@tauri-apps/api/core";
import {
	createPortableTextureUploader,
	materializePortablePreparedFrame,
	type PortablePreparedFrame,
} from "@/lib/headless/portable-frame";
import type { MediaAsset } from "@/lib/media/types";
import { featureRegistry } from "@/lib/plugins/registry";
import type {
	PreparedSceneFrame,
	SceneFrameMetadata,
} from "@/services/renderer/scene-frame-adapter";
import {
	dispatchFramePresentedAsync,
	HostSceneResources,
	prepareHostSceneFrame,
	type PrepareHostSceneFrameOptions,
} from "@/services/renderer/scene-frame-host";
import { HostTextureRasterizer } from "@/services/renderer/scene-rasterizer";
import type {
	RendererFrameRequest,
	RendererVideoCache,
} from "@/services/renderer/video-cache-resolver";
import type { NativeCompositor } from "../shims/native-compositor";
import { writeToTemp } from "../shims/native-file-source";
import { nativeFramePolicy } from "../shims/native-video-cache";
import type {
	NativeDecodedFrame,
	NativeVideoInfo,
} from "../tauri/native-codec-protocol";
import { nativeMediaPath } from "../tauri/native-media-path";
import type { invokeNative as defaultInvokeNative } from "../tauri/native-plugin";
import { resolveExportMediaAssets } from "./native-export-audio";
import type { TauriEventListen } from "./tauri-engine";

const DECODE_PENDING_DEADLINE_MS = 5_000;

export interface ExportFrameEvent {
	readonly requestId: string;
	readonly sessionId: string;
	readonly jobId: string;
	readonly frameIndex: number;
	readonly ticks: number;
	readonly ptsUs: number;
	readonly width: number;
	readonly height: number;
	readonly positionScale: number;
}

export interface TauriExportFrameOpenInput {
	readonly sessionId: string;
	readonly jobId: string;
	readonly sceneId: string;
	readonly document: ProjectDocument;
	readonly mediaSources: readonly MediaSourceDescriptor[];
}

export interface TauriExportFrameLease {
	dispose(): Promise<void>;
}

export interface TauriExportFrameBridge {
	shouldBind?(request?: ExportJobRequest): boolean;
	open(input: TauriExportFrameOpenInput): Promise<TauriExportFrameLease>;
}

interface OpenedExportMedia {
	readonly nativeMediaId: string;
	readonly rearNativeMediaId: string | null;
	readonly width: number;
	readonly height: number;
	readonly frameRate: number;
}

type NativeCodecInvoke = typeof defaultInvokeNative;

type RawInvoke = <T>(
	cmd: string,
	args?: InvokeArgs,
	options?: InvokeOptions,
) => Promise<T>;

function isPendingDecodeError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.includes("native-frame-pending:");
}

function yieldPendingDecode(error: unknown): Promise<void> {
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

async function decodeExactWithRetry(
	invokeNative: NativeCodecInvoke,
	nativeMediaId: string,
	timeSecs: number,
	isDisposed?: () => boolean,
): Promise<NativeDecodedFrame> {
	const deadline = Date.now() + DECODE_PENDING_DEADLINE_MS;
	while (true) {
		if (isDisposed?.()) {
			throw new Error("NativeExportVideoCache has been disposed");
		}
		try {
			return await invokeNative("native-codec", "media_decode_frame", {
				mediaId: nativeMediaId,
				timeSecs,
				exact: true,
			});
		} catch (error) {
			if (
				isDisposed?.() ||
				!isPendingDecodeError(error) ||
				Date.now() >= deadline
			) {
				throw error;
			}
			await yieldPendingDecode(error);
		}
	}
}

/**
 * Job-scoped native GPU video cache for offline export.
 *
 * Unlike `NativeVideoCache.getExactFrameAt` (which decodes 400px thumbnails for
 * cover/snapshot capture), this cache decodes full-resolution native GPU
 * textures (`media_decode_frame` with `exact: true`) on both primary and paired
 * rear tracks so panoramic/effect/gyro native exports stay zero-readback on the
 * host GPU without disturbing live preview sessions.
 */
export class NativeExportVideoCache implements RendererVideoCache {
	private readonly opened = new Map<string, OpenedExportMedia>();
	private readonly opening = new Map<string, Promise<OpenedExportMedia>>();
	private readonly decodedTextureIds = new Set<string>();
	private readonly sessionTextureIds = new Map<string, Set<string>>();
	private readonly frameSessionKeys = new Set<string>();
	private readonly frameTextureIds = new Set<string>();
	private policyReady: Promise<void> | null = null;
	private disposed = false;

	constructor(
		private readonly jobId: string,
		private readonly invokeRaw: RawInvoke,
		private readonly invokeNative: NativeCodecInvoke,
		private readonly decodeExactFrame?: (
			nativeMediaId: string,
			timeSecs: number,
		) => Promise<NativeDecodedFrame>,
	) {}

	private decodeExact(
		nativeMediaId: string,
		timeSecs: number,
	): Promise<NativeDecodedFrame> {
		if (this.decodeExactFrame) {
			return this.decodeExactFrame(nativeMediaId, timeSecs);
		}
		return decodeExactWithRetry(
			this.invokeNative,
			nativeMediaId,
			timeSecs,
			() => this.disposed,
		);
	}

	private resolveSessionKey(mediaId: string, instanceKey?: string): string {
		return instanceKey && instanceKey !== mediaId
			? `${mediaId}::${instanceKey}`
			: mediaId;
	}

	private async resolveNativeSourcePath(source: MediaSource): Promise<string> {
		if (source.kind === "native-path" || source.kind === "app-container-path") {
			const normalized = nativeMediaPath(source.path);
			await this.invokeRaw("media_allow_path", { path: normalized });
			return normalized;
		}
		if (source.kind === "content-uri") {
			return source.uri;
		}
		if (source.kind === "file") {
			const tempPath = await writeToTemp(source.file);
			await this.invokeRaw("media_allow_path", { path: tempPath });
			return tempPath;
		}
		throw new Error(
			`Unsupported native export media source: ${String(source)}`,
		);
	}

	private async ensureOpen(
		sessionKey: string,
		source: MediaSource,
	): Promise<OpenedExportMedia> {
		if (this.disposed) {
			throw new Error("NativeExportVideoCache has been disposed");
		}
		const existing = this.opened.get(sessionKey);
		if (existing) return existing;
		const inflight = this.opening.get(sessionKey);
		if (inflight) return inflight;

		const opening = (async (): Promise<OpenedExportMedia> => {
			if (!this.policyReady) {
				this.policyReady = initializeNativeMediaPolicy();
			}
			await this.policyReady;
			const nativeMediaId = `export-frame:${this.jobId}:${sessionKey}`;
			const path = await this.resolveNativeSourcePath(source);
			const videoInfo: NativeVideoInfo = await this.invokeNative(
				"native-codec",
				"media_open",
				{ mediaId: nativeMediaId, path },
			);
			const rearIdentity =
				videoInfo.videoTrackCount >= 2
					? getNativeTrackIdentity({
							mediaId: `${sessionKey}:rear`,
							nativeMediaId,
							trackCount: videoInfo.videoTrackCount,
							trackIndex: 1,
						})
					: null;
			const entry: OpenedExportMedia = {
				nativeMediaId,
				rearNativeMediaId: rearIdentity?.decoderMediaId ?? null,
				width: videoInfo.width,
				height: videoInfo.height,
				frameRate: videoInfo.frameRate,
			};
			if (this.disposed) {
				await this.closeOpened(entry);
				throw new Error("NativeExportVideoCache disposed while opening media");
			}
			this.opened.set(sessionKey, entry);
			return entry;
		})();

		this.opening.set(sessionKey, opening);
		try {
			return await opening;
		} finally {
			if (this.opening.get(sessionKey) === opening) {
				this.opening.delete(sessionKey);
			}
		}
	}

	private recordSessionTexture(sessionKey: string, textureId: string): void {
		this.decodedTextureIds.add(textureId);
		this.frameTextureIds.add(textureId);
		let owned = this.sessionTextureIds.get(sessionKey);
		if (!owned) {
			owned = new Set();
			this.sessionTextureIds.set(sessionKey, owned);
		}
		owned.add(textureId);
	}

	private async releaseTextureIds(
		textureIds: readonly string[],
	): Promise<void> {
		if (textureIds.length === 0) return;
		await Promise.allSettled(
			textureIds.map((id) =>
				this.invokeRaw("gpu_release_texture", { id }).catch(() => undefined),
			),
		);
	}

	/** Reset active per-frame tracking before preparing the next export frame. */
	beginFrame(): void {
		this.frameSessionKeys.clear();
		this.frameTextureIds.clear();
	}

	/**
	 * Release decoded textures and close clip decoders that were NOT referenced
	 * by the frame just prepared. Rust's `ExportFrameBridge` only requests frame
	 * `N` after `export_feed_frame(N - 1)` finishes, so resources from prior cuts
	 * are guaranteed consumed and retiring them here bounds VRAM and DXVA session
	 * counts across long multi-cut exports.
	 *
	 * GPU textures are released BEFORE closing native decoders so D3D12 planar
	 * import wrappers drop their COM references before DXVA tears down its pool.
	 */
	async retireUnusedAfterFrame(): Promise<void> {
		const staleTextures: string[] = [];
		for (const id of [...this.decodedTextureIds]) {
			if (!this.frameTextureIds.has(id)) {
				this.decodedTextureIds.delete(id);
				staleTextures.push(id);
			}
		}
		if (staleTextures.length > 0) {
			for (const [key, owned] of this.sessionTextureIds.entries()) {
				for (const id of staleTextures) owned.delete(id);
				if (owned.size === 0) this.sessionTextureIds.delete(key);
			}
		}
		const staleSessions: OpenedExportMedia[] = [];
		for (const [key, entry] of [...this.opened.entries()]) {
			if (!this.frameSessionKeys.has(key)) {
				this.opened.delete(key);
				this.sessionTextureIds.delete(key);
				staleSessions.push(entry);
			}
		}
		if (staleTextures.length === 0 && staleSessions.length === 0) return;
		await this.releaseTextureIds(staleTextures);
		if (staleSessions.length > 0) {
			await Promise.allSettled(
				staleSessions.map((entry) => this.closeOpened(entry)),
			);
		}
	}

	async getFrameAt(
		request: RendererFrameRequest,
	): Promise<DecodedFrame | null> {
		return this.getExactFrameAt(request);
	}

	async getExactFrameAt(
		request: RendererFrameRequest & { videoTrack?: 0 | 1 },
	): Promise<DecodedFrame | null> {
		if (this.disposed) return null;
		const sessionKey = this.resolveSessionKey(
			request.mediaId,
			request.instanceKey,
		);
		this.frameSessionKeys.add(sessionKey);
		const info = await this.ensureOpen(sessionKey, request.source);
		const policy = nativeFramePolicy({
			time: request.time,
			frameRate: info.frameRate,
		});
		const targetTime = policy?.quantizedTimeSeconds ?? request.time;

		if (request.videoTrack === 1) {
			if (!info.rearNativeMediaId) return null;
			const rear = await this.decodeExact(info.rearNativeMediaId, targetTime);
			this.recordSessionTexture(sessionKey, rear.textureId);
			return {
				kind: "native-texture",
				textureId: rear.textureId,
				width: info.width,
				height: info.height,
				timestamp: rear.timestampSecs,
				sampleIndex: rear.sampleIndex ?? undefined,
			};
		}

		const [front, rear] = await Promise.all([
			this.decodeExact(info.nativeMediaId, targetTime),
			info.rearNativeMediaId
				? this.decodeExact(info.rearNativeMediaId, targetTime)
				: Promise.resolve(null),
		]);
		this.recordSessionTexture(sessionKey, front.textureId);
		if (rear) {
			this.recordSessionTexture(sessionKey, rear.textureId);
		}

		const pairedRear: DecodedFrame | null = rear
			? {
					kind: "native-texture",
					textureId: rear.textureId,
					width: info.width,
					height: info.height,
					timestamp: rear.timestampSecs,
					sampleIndex: rear.sampleIndex ?? undefined,
				}
			: null;

		return {
			kind: "native-texture",
			textureId: front.textureId,
			width: info.width,
			height: info.height,
			timestamp: front.timestampSecs,
			sampleIndex: front.sampleIndex ?? undefined,
			pairedRear,
		};
	}

	hasSecondaryTrack(mediaId: string, instanceKey?: string): boolean {
		const key = this.resolveSessionKey(mediaId, instanceKey);
		return (
			this.opened.get(key)?.rearNativeMediaId !== null &&
			this.opened.get(key)?.rearNativeMediaId !== undefined
		);
	}

	async releaseSourceOwner(owner: string): Promise<void> {
		const entries: OpenedExportMedia[] = [];
		const textureIds = new Set<string>();
		for (const [key, entry] of [...this.opened.entries()]) {
			if (!key.includes(`::${owner}`)) continue;
			this.opened.delete(key);
			entries.push(entry);
			const owned = this.sessionTextureIds.get(key);
			if (owned) {
				for (const id of owned) {
					textureIds.add(id);
					this.decodedTextureIds.delete(id);
				}
				this.sessionTextureIds.delete(key);
			}
		}
		await this.releaseTextureIds([...textureIds]);
		await Promise.allSettled(entries.map((entry) => this.closeOpened(entry)));
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		await Promise.allSettled([...this.opening.values()]);
		const textureIds = [...this.decodedTextureIds];
		this.decodedTextureIds.clear();
		this.sessionTextureIds.clear();
		await this.releaseTextureIds(textureIds);
		const entries = [...this.opened.values()];
		this.opened.clear();
		await Promise.allSettled(entries.map((entry) => this.closeOpened(entry)));
	}

	private async closeOpened(entry: OpenedExportMedia): Promise<void> {
		const ids = [
			...(entry.rearNativeMediaId &&
			entry.rearNativeMediaId !== entry.nativeMediaId
				? [entry.rearNativeMediaId]
				: []),
			entry.nativeMediaId,
		];
		await Promise.allSettled(
			ids.map((mediaId) =>
				this.invokeNative("native-codec", "media_close", { mediaId }).catch(
					() => undefined,
				),
			),
		);
	}
}

async function prepareGyroForExportMetadata(
	metadata: SceneFrameMetadata,
	mediaAssets: readonly MediaAsset[],
): Promise<void> {
	const stabilizer = featureRegistry.getStabilizerService();
	if (!stabilizer?.prepare) return;
	const mediaById = new Map(mediaAssets.map((asset) => [asset.id, asset]));
	for (const entry of metadata.entries) {
		if (entry.type !== "video" || entry.sourceTime === undefined) continue;
		if (entry.params["gyro.enabled"] !== true) continue;
		const raw =
			typeof entry.raw === "object" && entry.raw !== null
				? (entry.raw as Record<string, unknown>)
				: {};
		const mediaId = raw.mediaId;
		if (typeof mediaId !== "string") continue;
		const asset = mediaById.get(mediaId);
		if (!asset) continue;
		await stabilizer.prepare(
			asset.id,
			asset as unknown as Record<string, unknown>,
			entry.params,
		);
	}
}

export interface CreateTauriExportFrameBridgeOptions {
	readonly invokeRaw: RawInvoke;
	readonly invokeNative: NativeCodecInvoke;
	readonly listen: TauriEventListen;
	readonly decodeExactFrame?: (
		nativeMediaId: string,
		timeSecs: number,
	) => Promise<NativeDecodedFrame>;
	readonly nativeCompositor: Pick<
		NativeCompositor,
		| "nativeGpu"
		| "ensurePluginShadersRegistered"
		| "isFallbackActive"
		| "isExportActive"
		| "beginExport"
		| "endExport"
		| "runProgramPasses"
		| "resetProgramResources"
		| "releaseProgramResources"
		| "renderIndependent"
		| "renderIndependentBitmap"
		| "releaseIndependentNamespace"
	>;
	readonly resolveAssets?: (
		sources: readonly MediaSourceDescriptor[],
		document?: ProjectDocument,
	) => Promise<MediaAsset[]>;
	readonly prepareFrame?: (
		request: Parameters<typeof prepareHostSceneFrame>[0],
		mediaAssets: readonly MediaAsset[],
		options: PrepareHostSceneFrameOptions,
	) => Promise<PreparedSceneFrame>;
	readonly materializeFrame?: (
		frame: PreparedSceneFrame["frame"],
		textures: PreparedSceneFrame["textures"],
		uploader: ReturnType<typeof createPortableTextureUploader>,
		namespace: string,
	) => Promise<PortablePreparedFrame>;
}

export function createTauriExportFrameBridge({
	invokeRaw,
	invokeNative,
	listen,
	decodeExactFrame,
	nativeCompositor,
	resolveAssets = resolveExportMediaAssets,
	prepareFrame = prepareHostSceneFrame,
	materializeFrame = (frame, textures, uploader, namespace) =>
		materializePortablePreparedFrame(frame, textures, { uploader, namespace }),
}: CreateTauriExportFrameBridgeOptions): TauriExportFrameBridge {
	return {
		shouldBind(request) {
			const explicit = request?.encoderConfig?.backend;
			if (explicit === "web") return false;
			const encodeState = featureRegistry
				.getCodecBackendRouter()
				.getSnapshot().encode;
			if (explicit === "native") {
				return encodeState.capabilities?.encode.available !== false;
			}
			return (
				encodeState.selected === "native" &&
				encodeState.capabilities?.encode.available === true
			);
		},
		async open(input) {
			const scene = input.document.scenes.find(
				(entry) => entry.sceneId === input.sceneId,
			);
			if (!scene) {
				throw new Error(
					`Export scene unavailable for native host frame bridge: ${input.sceneId}`,
				);
			}
			await nativeCompositor.ensurePluginShadersRegistered();
			if (nativeCompositor.isFallbackActive()) {
				throw new Error(
					"Native GPU compositor is unavailable for native export",
				);
			}
			let exportOwnershipAcquired = false;
			if (!nativeCompositor.isExportActive()) {
				await nativeCompositor.beginExport();
				exportOwnershipAcquired = true;
			}

			const scope = `export-frame:${input.jobId}`;
			let mediaAssetsPromise: Promise<MediaAsset[]> | null = null;
			const getMediaAssets = (): Promise<MediaAsset[]> => {
				if (!mediaAssetsPromise) {
					mediaAssetsPromise = resolveAssets(
						input.mediaSources,
						input.document,
					);
				}
				return mediaAssetsPromise;
			};
			const videoCache = new NativeExportVideoCache(
				input.jobId,
				invokeRaw,
				invokeNative,
				decodeExactFrame,
			);
			const resources = new HostSceneResources({
				sourceOwner: `${scope}:`,
				videoCache,
				compositor: nativeCompositor,
			});
			const rasterizer = new HostTextureRasterizer();
			const uploader = createPortableTextureUploader({
				upload: async (_scope, textureId, width, height, rgba) => {
					await invokeRaw("gpu_upload_texture_bin", rgba, {
						headers: {
							"x-texture-id": textureId,
							"x-width": String(width),
							"x-height": String(height),
						},
					});
				},
				release: async (textureId) => {
					await invokeRaw("gpu_release_texture", { id: textureId }).catch(
						() => undefined,
					);
				},
			});

			let closed = false;
			let disposal: Promise<void> | null = null;
			const inFlight = new Set<Promise<void>>();
			const eventName = `rimecut:headless:export-frame:${input.jobId}`;
			let unlisten: (() => Promise<void> | void) | null = null;

			const disposeInternal = async (): Promise<void> => {
				closed = true;
				try {
					await unlisten?.();
				} catch {
					// Best effort listener teardown.
				}
				await Promise.allSettled([...inFlight]);
				try {
					resources.dispose();
					await resources.whenDisposed();
				} catch {
					// Cleanup errors stay contained on teardown.
				}
				try {
					rasterizer.free();
				} catch {
					// Best effort rasterizer release.
				}
				await uploader.disposeScope?.(scope).catch(() => undefined);
				await videoCache.dispose().catch(() => undefined);
				if (exportOwnershipAcquired) {
					exportOwnershipAcquired = false;
					nativeCompositor.endExport();
				}
			};

			try {
				unlisten = await listen<ExportFrameEvent>(eventName, (req) => {
					if (closed || req.jobId !== input.jobId) return;
					const task = (async () => {
						try {
							const mediaAssets = await getMediaAssets();
							videoCache.beginFrame();
							const prepared = await prepareFrame(
								{
									payload: scene.payload,
									time: req.ticks,
									width: req.width,
									height: req.height,
									positionScale: req.positionScale,
									background: input.document.renderSettings?.background,
								},
								mediaAssets,
								{
									resources,
									rasterizer,
									projectId: input.document.projectId,
									exact: true,
									strictMotionGauges: true,
									videoCache,
									prepareMetadata: (metadata) =>
										prepareGyroForExportMetadata(metadata, mediaAssets),
									runProgramPasses: (submission, textures) =>
										nativeCompositor.runProgramPasses(submission, textures),
								},
							);
							let portable: PortablePreparedFrame;
							try {
								await nativeCompositor.ensurePluginShadersRegistered(
									prepared.frame,
								);
								portable = await materializeFrame(
									prepared.frame,
									prepared.textures,
									uploader,
									scope,
								);
								await dispatchFramePresentedAsync(
									prepared,
									true,
									(submission) => nativeCompositor.runProgramPasses(submission),
								);
							} catch (error) {
								await dispatchFramePresentedAsync(
									prepared,
									false,
									(submission) => nativeCompositor.runProgramPasses(submission),
								);
								throw error;
							} finally {
								prepared.release();
							}
							await videoCache.retireUnusedAfterFrame();
							await invokeRaw("headless_complete_export_frame", {
								sessionId: req.sessionId,
								jobId: req.jobId,
								requestId: req.requestId,
								frame: portable,
							});
						} catch (error) {
							const message =
								error instanceof Error ? error.message : String(error);
							await invokeRaw("headless_complete_export_frame", {
								sessionId: req.sessionId,
								jobId: req.jobId,
								requestId: req.requestId,
								error: message,
							}).catch(() => undefined);
						}
					})();
					inFlight.add(task);
					void task.finally(() => inFlight.delete(task));
				});
			} catch (error) {
				await disposeInternal();
				throw error;
			}

			return {
				dispose() {
					if (!disposal) disposal = disposeInternal();
					return disposal;
				},
			};
		},
	};
}
