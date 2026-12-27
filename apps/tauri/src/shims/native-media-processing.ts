import { mediaTypeFromExtensionJson } from "rimecut-wasm";
import { CodecBackendFailure, type MediaSource } from "@rimecut/api";
import { toast } from "sonner";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { stat } from "@tauri-apps/plugin-fs";
import type { MediaTelemetry } from "@rimecut/media-telemetry";
import {
	preparePathTelemetry,
	extractPathTelemetry as extractHostTelemetry,
	type PreparedTelemetry,
} from "./native-telemetry";
import {
	attachVideoFrameTimes,
	preparedTelemetryMetadata,
	registerNativeTelemetryTask,
	restoreMediaAssetBackgroundTasks as restoreNativeTelemetry,
} from "./native-telemetry-background";
import { getMediaTypeFromFile } from "@/lib/media/media-utils";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { ensureAllPlugins } from "@/lib/plugins/loader";
import { mediaFormatRegistry } from "@/lib/plugins/format-registry";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { featureRegistry } from "@/lib/plugins/registry";
import { projectDecodePreferenceForMedia } from "@/lib/codecs/project-codec-policy";
import type { MediaAsset, MediaType } from "@/lib/media/types";
import {
	probeVideoDisplayGeometry,
	probeVideoFile,
	probeVideoRotation,
	probeVideoCodec,
} from "@/lib/media/mediabunny";
import { registerVideoPosterBackgroundTask } from "@/lib/media/video-poster";
import { generateImageThumbnailFromBlob } from "@/lib/media/image-thumbnail";
import { mediaInputSourceAdapter } from "./native-media-input-source";
import { generateUUID } from "@/utils/id";
import { getNativePluginStatus, invokeNative } from "../tauri/native-plugin";
import { retainedProbeRegistry } from "./native-probe-registry";
import { isRecordingSource } from "./recording-source";
import { checkMediaAdmission } from "@/lib/media/media-admission";
import {
	useMediaAdmissionStore,
	type MediaRejectionItem,
} from "@/stores/media-admission-store";

async function persistFile(sourcePath: string): Promise<string> {
	return invoke<string>("media_persist_file", { sourcePath });
}

export interface ProcessedMediaAsset extends MediaAsset {}

async function applyProjectProresCodecPolicy(
	videoCodec: string | undefined,
): Promise<void> {
	if (videoCodec !== "prores") return;
	const decode = featureRegistry.getCodecBackendRouter().getSnapshot().decode;
	const preference = projectDecodePreferenceForMedia({
		platform: getCurrentPlatform(),
		media: [{ videoCodec }],
		configured: decode.configured,
	});
	if (
		decode.selected !== preference &&
		!(await featureRegistry.selectCodecBackend("decode", preference))
	) {
		throw new Error(
			"Unable to activate the " +
				preference +
				" codec/GPU pair for ProRes media",
		);
	}
}

/** Recover old Native imports with coded pixels and an already persisted poster. */
export async function restoreMediaAssetBackgroundTasks(
	asset: MediaAsset,
	signal?: AbortSignal,
): Promise<MediaAsset> {
	signal?.throwIfAborted();
	const platform = getCurrentPlatform();
	if (
		(platform === "windows" || platform === "macos" || platform === "ios") &&
		asset.type === "video" &&
		!asset.panoramic &&
		asset.rotation === undefined
	) {
		try {
			const geometry = await probeVideoDisplayGeometry(asset.source);
			if (geometry.rotation) {
				asset = {
					...asset,
					...geometry,
					dimensionSpace: "display",
					thumbnailUrl: undefined,
				};
			}
		} catch (error) {
			console.debug("[processing] legacy display geometry unavailable:", error);
		}
		signal?.throwIfAborted();
	}
	return restoreNativeTelemetry(asset, signal);
}

/**
 * Web-parity probe exports. The web module (`lib/media/processing.ts`)
 * exposes these for callers like template media import; this shim must
 * provide the same surface so aliased imports resolve on the Tauri host.
 * Signatures take a `File` like the web module — native source handling
 * stays internal to `processMediaAssets`.
 */
export async function generateImageThumbnail({
	imageFile,
}: {
	imageFile: File;
}): Promise<{ thumbnailUrl: string; width: number; height: number }> {
	return imageThumbnailFromSource({
		source: { kind: "file", file: imageFile },
	});
}

export const getMediaDuration = ({ file }: { file: File }): Promise<number> =>
	mediaDurationFromSource({
		source: { kind: "file", file },
		mediaType: file.type.startsWith("video/") ? "video" : "audio",
	});

function selectedDecodeBackend(): "native" | "web" {
	const state = featureRegistry.getCodecBackendRouter().getSnapshot().decode;
	if (state.selected) return state.selected;
	throw new CodecBackendFailure(
		state.terminalError ?? {
			code: "backend-not-selected",
			recoverable: false,
			platformDetail: "No decode backend is selected for media import",
		},
	);
}

function getMediaTypeFromExtension(name: string): MediaType | null {
	return (
		mediaFormatRegistry.getMediaType(name) ??
		(mediaTypeFromExtensionJson(name) as MediaType | undefined) ??
		null
	);
}

export async function extractPathTelemetry(
	path: string,
	source?: MediaSource,
): Promise<MediaTelemetry> {
	await ensureAllPlugins();
	const activeSource: MediaSource = source ?? {
		kind: "native-path",
		path,
	};
	const results = await injectionDispatcher.dispatchAsync(
		"media.telemetryExtract",
		{
			source: activeSource,
			path,
			extractWithHost: async (requiredBrand: string) => {
				return extractHostTelemetry(path, activeSource, requiredBrand);
			},
		},
	);
	const claimedResult = results.find((r) => r?.claimed);
	if (claimedResult) {
		if (claimedResult.error) {
			throw new Error(claimedResult.error);
		}
		if (claimedResult.telemetry) {
			return claimedResult.telemetry as MediaTelemetry;
		}
		throw new Error("Claimed telemetry parser returned no data");
	}
	return extractHostTelemetry(path, activeSource);
}

async function attachNativeTelemetry({
	nativeSourcePath,
	name,
	mediaId,
	width,
	height,
	pluginMetadata,
}: {
	nativeSourcePath: string;
	name: string;
	mediaId: string;
	width: number;
	height: number;
	pluginMetadata: Record<string, unknown>;
}): Promise<PreparedTelemetry | undefined> {
	try {
		if (!(width > 0 && height > 0)) return undefined;
		const prepared = await preparePathTelemetry(nativeSourcePath);
		Object.assign(
			pluginMetadata,
			await preparedTelemetryMetadata(
				prepared,
				{ id: mediaId, name, width, height },
				false,
			),
		);
		return prepared;
	} catch (error) {
		console.debug("[processing] telemetry preparation failed:", error);
		return undefined;
	}
}

export async function probePluginMetadata({
	id,
	source,
	width,
	height,
	duration,
}: {
	readonly id: string;
	readonly source: MediaSource;
	readonly width: number;
	readonly height: number;
	readonly duration: number;
}): Promise<Record<string, unknown>> {
	await ensureAllPlugins();
	const contributions = await injectionDispatcher.dispatchAsync("media.probe", {
		id,
		source,
		width,
		height,
		duration,
		mediaType: "video",
	});
	return Object.assign({}, ...contributions);
}

function getFileMediaType(file: File): MediaType | null {
	return getMediaTypeFromFile({ file }) ?? getMediaTypeFromExtension(file.name);
}

async function imageThumbnailFromSource({
	source,
}: {
	source: MediaSource;
}): Promise<{ thumbnailUrl: string; width: number; height: number }> {
	const blob = await mediaInputSourceAdapter.readBlob(source);
	return generateImageThumbnailFromBlob({ blob });
}

async function probeVideoNative(nativePath: string): Promise<{
	width: number;
	height: number;
	duration: number;
	fps: number;
	probeId: string;
	videoTrackCount: number;
	rotation?: number;
}> {
	const probeId = `__probe_${Date.now()}`;
	const info = await invokeNative("native-codec", "media_open", {
		mediaId: probeId,
		path: nativePath,
	});
	retainedProbeRegistry.retain(nativePath, probeId);
	// Don't close — native-video-cache will claim via media_transfer
	return {
		width: info.width,
		height: info.height,
		duration: info.durationSecs,
		fps: Math.round(info.frameRate),
		probeId,
		videoTrackCount: info.videoTrackCount,
		rotation: info.rotation,
	};
}

function mediaDurationFromSource({
	source,
	mediaType,
}: {
	source: MediaSource;
	mediaType: "video" | "audio";
}): Promise<number> {
	const src =
		source.kind === "file"
			? URL.createObjectURL(source.file)
			: source.kind === "content-uri"
				? source.uri
				: convertFileSrc(source.path);
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const element = document.createElement(mediaType) as HTMLVideoElement;

	element.addEventListener("loadedmetadata", () => {
		resolve(element.duration);
		if (source.kind === "file") URL.revokeObjectURL(src);
		element.remove();
	});

	element.addEventListener("error", () => {
		reject(new Error("Could not load media"));
		if (source.kind === "file") URL.revokeObjectURL(src);
		element.remove();
	});

	element.src = src;
	element.load();
	return promise;
}

function getDisplayUrl(source: MediaSource): string {
	switch (source.kind) {
		case "file":
			return URL.createObjectURL(source.file);
		case "native-path":
		case "app-container-path":
			return mediaInputSourceAdapter.createDisplayUrl(source);
		case "content-uri":
			return source.uri;
		default:
			return assertNever(source);
	}
}

function assertNever(value: never): never {
	throw new Error(`Unsupported media source: ${JSON.stringify(value)}`);
}

function getSourceName(source: MediaSource): string {
	switch (source.kind) {
		case "file":
			return source.file.name;
		case "native-path":
		case "app-container-path":
			return source.path.split(/[\\/]/).pop() ?? "file";
		case "content-uri":
			return source.displayName ?? source.uri.split(/[\\/]/).pop() ?? "file";
		default:
			return assertNever(source);
	}
}

interface PlannedRecording {
	locator: string;
	paths: string[];
}

async function groupRecordingSources(
	sources: MediaSource[],
): Promise<MediaSource[]> {
	const paths = sources.flatMap((source) =>
		source.kind === "native-path" ? [source.path] : [],
	);
	const decode = featureRegistry.getCodecBackendRouter().getSnapshot().decode;
	if (paths.length < 2 || decode.selected !== "web") return sources;
	try {
		const recordings = await invoke<PlannedRecording[]>(
			"media_plan_recordings",
			{ paths },
		);
		const first = new Map(
			recordings.map((recording) => [recording.paths[0], recording.locator]),
		);
		const members = new Set(recordings.flatMap((recording) => recording.paths));
		return sources.flatMap<MediaSource>((source) => {
			if (source.kind !== "native-path" || !members.has(source.path))
				return [source];
			const recording = first.get(source.path);
			return recording ? [{ kind: "app-container-path", path: recording }] : [];
		});
	} catch (error) {
		console.warn("[processing] continuous recording planning failed", error);
		return sources;
	}
}

export async function processMediaAssets({
	sources,
	onProgress,
}: {
	sources: readonly MediaSource[];
	onProgress?: ({ progress }: { progress: number }) => void;
}): Promise<ProcessedMediaAsset[]> {
	await ensureAllPlugins();
	const admittedSources: MediaSource[] = [];
	const rejections: MediaRejectionItem[] = [];

	for (const source of sources) {
		const admission = await checkMediaAdmission(source);
		if (admission.admitted) {
			admittedSources.push(source);
		} else if (admission.rejection) {
			rejections.push(admission.rejection);
		}
	}

	if (rejections.length > 0) {
		useMediaAdmissionStore.getState().showRejections(rejections);
	}

	const processedAssets: ProcessedMediaAsset[] = [];

	const importSources = await groupRecordingSources(admittedSources);
	const total = importSources.length;
	let completed = 0;

	for (const selectedSource of importSources) {
		let source = selectedSource;
		const file = source.kind === "file" ? source.file : undefined;
		const name = getSourceName(source);
		const fileType =
			injectionDispatcher
				.dispatch("media.typeDetect", { fileName: name, source })
				.find((result) => result != null)?.mediaType ??
			(file ? getFileMediaType(file) : getMediaTypeFromExtension(name));

		if (!fileType) {
			toast.error(`Unsupported file type: ${name}`);
			continue;
		}

		if (source.kind === "native-path") {
			source = {
				kind: "app-container-path",
				path: await persistFile(source.path),
			};
		}
		const activePath =
			source.kind === "app-container-path" ? source.path : undefined;
		const nativeSourcePath =
			source.kind === "content-uri" ? source.uri : activePath;
		const url = getDisplayUrl(source);
		const recording = activePath !== undefined && isRecordingSource(activePath);
		const sourceStats =
			activePath && !recording ? await stat(activePath) : null;
		const size =
			file?.size ??
			sourceStats?.size ??
			(recording ? await mediaInputSourceAdapter.getSize(source) : undefined) ??
			(source.kind === "content-uri" ? source.size : undefined) ??
			0;
		const lastModified =
			file?.lastModified ?? sourceStats?.mtime?.getTime() ?? Date.now();

		let thumbnailUrl: string | undefined;
		let duration: number | undefined;
		let width: number | undefined;
		let height: number | undefined;
		let fps: number | undefined;
		let hasAudio: boolean | undefined;
		let videoCodec: string | undefined;
		let rotation: number | undefined;
		let dimensionSpace: MediaAsset["dimensionSpace"];
		const id = generateUUID();
		const pluginMetadata: Record<string, unknown> = {};
		let telemetryPreparation: PreparedTelemetry | undefined;
		Object.assign(pluginMetadata, mediaFormatRegistry.getPresets(name) ?? {});

		try {
			if (fileType === "image") {
				const result = await imageThumbnailFromSource({ source });
				thumbnailUrl = result.thumbnailUrl;
				width = result.width;
				height = result.height;
			} else if (fileType === "video") {
				try {
					videoCodec = (await probeVideoCodec(source)) ?? undefined;
					await applyProjectProresCodecPolicy(videoCodec);
				} catch (error) {
					console.debug("[processing] container codec probe deferred:", error);
				}
				if (
					nativeSourcePath &&
					!recording &&
					selectedDecodeBackend() === "native"
				) {
					try {
						const info = await probeVideoNative(nativeSourcePath);
						width = info.width;
						height = info.height;
						duration = info.duration;
						fps = info.fps;
						// Windows DXVA/MF and Apple VideoToolbox output unrotated coded frames;
						// Android orientation remains unverified.
						const currentPlatform = getCurrentPlatform();
						if (
							currentPlatform === "windows" ||
							currentPlatform === "macos" ||
							currentPlatform === "ios"
						) {
							dimensionSpace = "coded";
							if (
								typeof info.rotation === "number" &&
								Number.isFinite(info.rotation)
							) {
								rotation = ((Math.round(info.rotation) % 360) + 360) % 360;
							} else {
								try {
									rotation = await probeVideoRotation({ source });
								} catch (error) {
									console.debug(
										"[processing] native track rotation probe failed:",
										error,
									);
								}
							}
						}
						Object.assign(
							pluginMetadata,
							await probePluginMetadata({
								id,
								source,
								width: width ?? 0,
								height: height ?? 0,
								duration: duration ?? 0,
							}),
						);
						if (width && height) {
							await ensureAllPlugins();
							telemetryPreparation = await attachNativeTelemetry({
								nativeSourcePath,
								name,
								mediaId: id,
								width,
								height,
								pluginMetadata,
							});
						}
						const decodeStrategies = await injectionDispatcher.dispatchAsync(
							"media.decodeOpen",
							{
								mediaId: id,
								source,
								metadata: pluginMetadata,
								videoTrackCount: info.videoTrackCount,
							},
						);
						const decodeStrategy = decodeStrategies.find(
							(strategy) => strategy != null,
						);
						if (decodeStrategy) pluginMetadata.decodeStrategy = decodeStrategy;
					} catch (error) {
						console.error(
							"[processing] native video processing failed:",
							error,
						);
						await featureRegistry.reportCodecFailure("decode", error);
						throw error;
					}
				} else {
					try {
						const videoData = await probeVideoFile({ source });
						videoCodec ??= videoData.codec ?? undefined;
						await applyProjectProresCodecPolicy(videoCodec);
						duration = videoData.duration;
						width = videoData.width;
						height = videoData.height;
						fps = Number.isFinite(videoData.fps)
							? Math.round(videoData.fps)
							: undefined;
						hasAudio = videoData.hasAudio;
						rotation = videoData.rotation || undefined;

						if (nativeSourcePath && width && height) {
							telemetryPreparation = await attachNativeTelemetry({
								nativeSourcePath,
								name,
								mediaId: id,
								width,
								height,
								pluginMetadata,
							});
						}

						Object.assign(
							pluginMetadata,
							await probePluginMetadata({
								id,
								source,
								width: videoData.width ?? 0,
								height: videoData.height ?? 0,
								duration: videoData.duration ?? 0,
							}),
						);
						await ensureAllPlugins();
						if (
							nativeSourcePath &&
							pluginMetadata.videoTrackCount === 2 &&
							pluginMetadata.codecPreference === "native"
						) {
							try {
								if ((await getNativePluginStatus("native-codec")).loaded) {
									const paired = await probeVideoNative(nativeSourcePath);
									if (paired.videoTrackCount === 2 && paired.duration > 0) {
										duration = Math.min(duration, paired.duration);
									}
								}
							} catch (error) {
								console.debug("[processing] paired video probe failed:", error);
							}
						}
						await ensureAllPlugins();
						const decodeStrategies = await injectionDispatcher.dispatchAsync(
							"media.decodeOpen",
							{
								mediaId: id,
								source,
								metadata: pluginMetadata,
							},
						);
						const decodeStrategy = decodeStrategies.find(
							(strategy) => strategy != null,
						);
						if (decodeStrategy) pluginMetadata.decodeStrategy = decodeStrategy;
					} catch (error) {
						const message =
							error instanceof Error
								? error.message
								: "Could not process video";
						toast.error(`Couldn't process ${name}`, {
							description: message,
						});
					}
				}
			} else if (fileType === "audio") {
				duration = await mediaDurationFromSource({
					source,
					mediaType: "audio",
				});
			}

			const asset: ProcessedMediaAsset = {
				id,
				name,
				type: fileType,
				source,
				size,
				lastModified,
				url,
				thumbnailUrl,
				duration,
				width,
				height,
				fps,
				hasAudio,
				videoCodec,
				rotation,
				...pluginMetadata,
				dimensionSpace,
			};
			if (nativeSourcePath && telemetryPreparation) {
				await attachVideoFrameTimes(asset);
				registerNativeTelemetryTask(
					asset,
					nativeSourcePath,
					telemetryPreparation,
				);
			}
			if (fileType === "video") registerVideoPosterBackgroundTask({ asset });
			processedAssets.push(asset);

			await new Promise((resolve) => setTimeout(resolve, 0));

			completed += 1;
			if (onProgress) {
				const percent = Math.round((completed / total) * 100);
				onProgress({ progress: percent });
			}
		} catch (error) {
			console.error("Error processing file:", name, error);
			toast.error(`Failed to process ${name}`, {
				description: error instanceof Error ? error.message : String(error),
			});
			if (source.kind === "file") URL.revokeObjectURL(url);
		}
	}

	return processedAssets;
}
