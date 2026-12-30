import type {
	CodecBackendExtension,
	CodecExportVideoCacheSession,
} from "@rimecut/api";
import type {
	ExportJobRequest,
	MediaSourceDescriptor,
	ProjectDocument,
} from "@rimecut/api/headless";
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
import type { NativeCompositor } from "../shims/native-compositor";
import { resolveExportMediaAssets } from "./native-export-audio";
import type { TauriEventListen } from "./tauri-engine";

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
	readonly backend?: string;
	readonly document: ProjectDocument;
	readonly mediaSources: readonly MediaSourceDescriptor[];
}

export interface TauriExportFrameLease {
	readonly resolvedBackendId?: string;
	dispose(): Promise<void>;
}

export interface TauriExportFrameBridge {
	shouldBind?(request?: ExportJobRequest): boolean;
	resolveBackend?(
		input: Pick<TauriExportFrameOpenInput, "backend" | "document">,
	): string | undefined;
	open(input: TauriExportFrameOpenInput): Promise<TauriExportFrameLease>;
}

type RawInvoke = <T>(
	cmd: string,
	args?: InvokeArgs,
	options?: InvokeOptions,
) => Promise<T>;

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
	readonly listen: TauriEventListen;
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
	readonly createVideoCache?: (
		jobId: string,
		backend?: string,
	) => CodecExportVideoCacheSession;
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

const WEB_CODEC_PROVIDER_ID = "org.rimecut.web-codec";

function resolveExportCodecBackend(
	requestedBackend: string | undefined,
	document?: ProjectDocument,
): CodecBackendExtension {
	const router = featureRegistry.getCodecBackendRouter();
	if (requestedBackend === "web") {
		throw new Error(
			"Web export backend does not use the native host export frame bridge",
		);
	}
	if (requestedBackend && requestedBackend !== "native") {
		const explicit =
			router.findByProviderId(requestedBackend) ?? router.get(requestedBackend);
		if (!explicit || explicit.binding === "web") {
			throw new Error(
				`Requested native export codec provider "${requestedBackend}" is not registered`,
			);
		}
		return explicit;
	}

	const docCodecId =
		document?.providers?.["runtime.media.codec/v1"]?.providerId;
	const docGpuId = document?.providers?.["runtime.gpu.device/v1"]?.providerId;
	if (requestedBackend === "native") {
		if (docCodecId && docCodecId !== WEB_CODEC_PROVIDER_ID) {
			const fromDoc =
				router.findByProviderId(docCodecId) ?? router.get(docCodecId);
			if (fromDoc && fromDoc.binding === "native") {
				return fromDoc;
			}
		}
		const selectedEncode = router.getSelected("encode");
		if (selectedEncode && selectedEncode.binding === "native") {
			return selectedEncode;
		}
		const selectedDecode = router.getSelected("decode");
		if (selectedDecode && selectedDecode.binding === "native") {
			return selectedDecode;
		}
		const defaultNative = router.get("native");
		if (defaultNative && defaultNative.binding === "native") {
			return defaultNative;
		}
		const catalogNative = router
			.list()
			.find((entry) => entry.binding === "native");
		if (catalogNative) {
			return catalogNative;
		}
	} else {
		if (
			docCodecId &&
			docCodecId !== WEB_CODEC_PROVIDER_ID &&
			(!docGpuId || docGpuId === docCodecId)
		) {
			const fromDoc =
				router.findByProviderId(docCodecId) ?? router.get(docCodecId);
			if (fromDoc && fromDoc.binding === "native") {
				return fromDoc;
			}
		}
		const selectedEncode = router.getSelected("encode");
		if (selectedEncode && selectedEncode.binding === "native") {
			return selectedEncode;
		}
	}

	throw new Error(
		"No active native codec provider is selected for native export",
	);
}

function createExportVideoCacheForJob(
	input: Pick<TauriExportFrameOpenInput, "jobId" | "backend" | "document">,
): {
	readonly videoCache: CodecExportVideoCacheSession;
	readonly resolvedBackendId: string;
} {
	const backend = resolveExportCodecBackend(input.backend, input.document);
	const resolvedBackendId = backend.providerId ?? backend.id;
	const factory = backend.services?.createExportVideoCache;
	if (!factory) {
		throw new Error(
			`Native codec provider "${resolvedBackendId}" does not supply an export video cache session`,
		);
	}
	return {
		videoCache: factory.call(backend.services, { jobId: input.jobId }),
		resolvedBackendId,
	};
}

export function createTauriExportFrameBridge({
	invokeRaw,
	listen,
	nativeCompositor,
	createVideoCache,
	resolveAssets = resolveExportMediaAssets,
	prepareFrame = prepareHostSceneFrame,
	materializeFrame = (frame, textures, uploader, namespace) =>
		materializePortablePreparedFrame(frame, textures, { uploader, namespace }),
}: CreateTauriExportFrameBridgeOptions): TauriExportFrameBridge {
	return {
		shouldBind(request) {
			const explicit = request?.encoderConfig?.backend;
			if (explicit === "web" || explicit === WEB_CODEC_PROVIDER_ID)
				return false;
			const router = featureRegistry.getCodecBackendRouter();
			if (explicit && explicit !== "native") {
				const target =
					router.findByProviderId(explicit) ?? router.get(explicit);
				return target ? target.binding === "native" : true;
			}
			const encodeState = router.getSnapshot().encode;
			if (explicit === "native") {
				if (encodeState.selected && encodeState.selected !== "web") {
					return encodeState.capabilities?.encode.available !== false;
				}
				return router.list().some((entry) => entry.binding === "native");
			}
			return (
				encodeState.selected !== null &&
				encodeState.selected !== "web" &&
				encodeState.capabilities?.encode.available === true
			);
		},
		resolveBackend(input) {
			try {
				const resolved = resolveExportCodecBackend(
					input.backend,
					input.document,
				);
				return resolved.providerId ?? resolved.id;
			} catch {
				return undefined;
			}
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
			const resolvedCache = createVideoCache
				? {
						videoCache: createVideoCache(input.jobId, input.backend),
						resolvedBackendId:
							input.backend === "native"
								? (() => {
										try {
											const resolved = resolveExportCodecBackend(
												input.backend,
												input.document,
											);
											return resolved.providerId ?? resolved.id;
										} catch {
											return undefined;
										}
									})()
								: input.backend,
					}
				: createExportVideoCacheForJob(input);
			const { videoCache, resolvedBackendId } = resolvedCache;
			await nativeCompositor.ensurePluginShadersRegistered();
			if (nativeCompositor.isFallbackActive()) {
				await videoCache.dispose().catch(() => undefined);
				throw new Error(
					"Native GPU compositor is unavailable for native export",
				);
			}
			let exportOwnershipAcquired = false;
			if (!nativeCompositor.isExportActive()) {
				try {
					await nativeCompositor.beginExport();
					exportOwnershipAcquired = true;
				} catch (error) {
					await videoCache.dispose().catch(() => undefined);
					throw error;
				}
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
			let pendingPresented: PreparedSceneFrame | null = null;
			let eventQueue: Promise<void> = Promise.resolve();
			const inFlight = new Set<Promise<void>>();
			const eventName = `rimecut:headless:export-frame:${input.jobId}`;
			let unlisten: (() => Promise<void> | void) | null = null;

			const dispatchPresentedFor = async (
				prepared: PreparedSceneFrame,
				presented: boolean,
			): Promise<void> => {
				const nativeTextures = prepared.textures.filter(
					(texture) => texture.kind === "native-texture",
				);
				try {
					await dispatchFramePresentedAsync(prepared, presented, (submission) =>
						nativeCompositor.runProgramPasses(submission, nativeTextures),
					);
				} finally {
					prepared.release();
				}
			};

			const flushPendingPresented = async (
				presented: boolean,
			): Promise<void> => {
				const pending = pendingPresented;
				if (!pending) return;
				pendingPresented = null;
				await dispatchPresentedFor(pending, presented);
			};

			const disposeInternal = async (): Promise<void> => {
				closed = true;
				try {
					await unlisten?.();
				} catch {
					// Best effort listener teardown.
				}
				await Promise.allSettled([...inFlight]);
				try {
					await flushPendingPresented(false);
				} catch {
					// Best effort teardown of trailing prepared frame.
				}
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
					const task = eventQueue.then(async () => {
						if (closed) return;
						try {
							// Flush the previous frame's presented feedback only after
							// Rust has submitted `feed(N - 1)` and dispatched frame `N`,
							// and before frame `N` overwrites or retires its native
							// GPU source/aux textures.
							await flushPendingPresented(true);
							if (closed) return;
							const mediaAssets = await getMediaAssets();
							videoCache.beginFrame?.();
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
							let completed = false;
							try {
								await nativeCompositor.ensurePluginShadersRegistered(
									prepared.frame,
								);
								const portable = await materializeFrame(
									prepared.frame,
									prepared.textures,
									uploader,
									scope,
								);
								await videoCache.retireUnusedAfterFrame?.();
								await invokeRaw("headless_complete_export_frame", {
									sessionId: req.sessionId,
									jobId: req.jobId,
									requestId: req.requestId,
									frame: portable,
								});
								completed = true;
								pendingPresented = prepared;
							} finally {
								if (!completed) {
									await dispatchPresentedFor(prepared, false);
								}
							}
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
					});
					eventQueue = task.catch(() => undefined);
					inFlight.add(task);
					void task.finally(() => inFlight.delete(task));
				});
			} catch (error) {
				await disposeInternal();
				throw error;
			}

			return {
				resolvedBackendId,
				dispose() {
					if (!disposal) disposal = disposeInternal();
					return disposal;
				},
			};
		},
	};
}
