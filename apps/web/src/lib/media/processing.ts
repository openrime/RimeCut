import type { MediaSource } from "@rimecut/api";
import { toast } from "sonner";
import { getMediaTypeFromFile } from "@/lib/media/media-utils";
import { formatStorageBytes } from "@/services/storage/quota";
import { storageService } from "@/services/storage/service";
import type { MediaAsset } from "@/lib/media/types";
import { probeVideoFile, probeVideoFrameTimesUs } from "./mediabunny";
import type { GyroMetadata } from "@rimecut/gyro-engine-wasm";
import {
	encodeVideoFrameTimes,
	hasInsvExposureClock,
	initializeVideoFrameTimes,
} from "@rimecut/media-telemetry";
import type { VideoFileProbe } from "./mediabunny";
import { generateImageThumbnailFromBlob } from "./image-thumbnail";
import { registerVideoPosterBackgroundTask } from "./video-poster";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { mediaFormatRegistry } from "@/lib/plugins/format-registry";
import { ensureAllPlugins } from "@/lib/plugins/loader";
import { generateUUID } from "@/utils/id";
import { featureRegistry } from "@/lib/plugins/registry";
import { projectDecodePreferenceForMedia } from "@/lib/codecs/project-codec-policy";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { checkMediaAdmission } from "./media-admission";
import {
	useMediaAdmissionStore,
	type MediaRejectionItem,
} from "@/stores/media-admission-store";

export interface ProcessedMediaAsset extends MediaAsset {}

export async function restoreMediaAssetBackgroundTasks(
	asset: MediaAsset,
	signal?: AbortSignal,
): Promise<MediaAsset> {
	signal?.throwIfAborted();
	registerVideoPosterBackgroundTask({ asset });
	return asset;
}

const getUnsupportedVideoDescription = ({
	codec,
}: {
	codec: VideoFileProbe["codec"];
}): string => {
	const codecLabel = codec ? codec.toUpperCase() : "this video codec";

	return codec === "hevc"
		? `${codecLabel} cannot be decoded in this browser, so this clip may not preview correctly. Convert it to H.264 MP4 or try importing it in Safari.`
		: `${codecLabel} cannot be decoded in this browser, so this clip may not preview correctly. Convert it to H.264 MP4 and reimport it.`;
};

const getStorageLimitDescription = ({
	fileSize,
	availableBytes,
}: {
	fileSize: number;
	availableBytes: number | null;
}): string => {
	const fileSizeLabel = formatStorageBytes({ bytes: fileSize });

	if (availableBytes === null) {
		return `File size is ${fileSizeLabel}.`;
	}

	return `File size is ${fileSizeLabel}, but only ${formatStorageBytes({
		bytes: availableBytes,
	})} is safely available in browser storage.`;
};

export async function generateImageThumbnail({
	imageFile,
}: {
	imageFile: File;
}): Promise<{ thumbnailUrl: string; width: number; height: number }> {
	return generateImageThumbnailFromBlob({ blob: imageFile });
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

	const total = admittedSources.length;
	let completed = 0;

	for (const source of admittedSources) {
		if (source.kind !== "file") {
			toast.error("This media source is not supported in the browser");
			continue;
		}
		const file = source.file;
		const fileType =
			injectionDispatcher
				.dispatch("media.typeDetect", {
					fileName: file.name,
					source,
				})
				.find((result) => result != null)?.mediaType ??
			getMediaTypeFromFile({ file });

		if (!fileType) {
			toast.error(`Unsupported file type: ${file.name}`);
			continue;
		}

		const storageCheck = await storageService.canStoreFile({
			size: file.size,
		});

		if (!storageCheck.canStore) {
			toast.error(`Not enough browser storage for ${file.name}`, {
				description: getStorageLimitDescription({
					fileSize: file.size,
					availableBytes: storageCheck.availableBytes,
				}),
			});
			continue;
		}

		const url = URL.createObjectURL(file);
		const id = generateUUID();
		let thumbnailUrl: string | undefined;
		let duration: number | undefined;
		let width: number | undefined;
		let height: number | undefined;
		let fps: number | undefined;
		let hasAudio: boolean | undefined;
		let videoCodec: string | undefined;
		let rotation: number | undefined;
		const pluginMetadata: Record<string, unknown> = {};
		Object.assign(
			pluginMetadata,
			mediaFormatRegistry.getPresets(file.name) ?? {},
		);

		try {
			if (fileType === "image") {
				const result = await generateImageThumbnail({ imageFile: file });
				thumbnailUrl = result.thumbnailUrl;
				width = result.width;
				height = result.height;
			} else if (fileType === "video") {
				try {
					const videoData = await probeVideoFile({ source });
					duration = videoData.duration;
					width = videoData.width;
					height = videoData.height;
					fps = Number.isFinite(videoData.fps)
						? Math.round(videoData.fps)
						: undefined;
					hasAudio = videoData.hasAudio;
					videoCodec = videoData.codec ?? undefined;
					if (videoCodec === "prores") {
						const decode = featureRegistry
							.getCodecBackendRouter()
							.getSnapshot().decode;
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
					rotation = videoData.rotation || undefined;

					await ensureAllPlugins();
					const detectorMetadata = await injectionDispatcher.dispatchAsync(
						"media.probe",
						{
							id,
							source,
							width: videoData.width ?? 0,
							height: videoData.height ?? 0,
							duration: videoData.duration ?? 0,
							mediaType: "video",
						},
					);
					Object.assign(pluginMetadata, ...detectorMetadata);
					const gyro = pluginMetadata.gyro as GyroMetadata | undefined;
					if (
						gyro &&
						(gyro.frameTimestampAnchor ||
							gyro.imuTimestampsVideoRelative ||
							(file.name.toLowerCase().endsWith(".insv") &&
								hasInsvExposureClock(gyro)))
					) {
						try {
							await initializeVideoFrameTimes();
							const times = await probeVideoFrameTimesUs(source, duration);
							if (times.length)
								gyro.videoFrameTimesUs = encodeVideoFrameTimes(times);
						} catch (error) {
							console.warn("Video frame time probing failed", error);
						}
					}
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

					if (!videoData.canDecode) {
						toast.error(`Can't preview ${file.name}`, {
							description: getUnsupportedVideoDescription({
								codec: videoData.codec,
							}),
						});
					}
				} catch (error) {
					const message =
						error instanceof Error ? error.message : "Could not process video";

					toast.error(`Couldn't process ${file.name}`, {
						description: message,
					});
				}
			} else if (fileType === "audio") {
				duration = await getMediaDuration({ file });
			}

			const asset: ProcessedMediaAsset = {
				id,
				name: file.name,
				type: fileType,
				source,
				size: file.size,
				lastModified: file.lastModified,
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
			};
			if (fileType === "video") registerVideoPosterBackgroundTask({ asset });
			processedAssets.push(asset);

			await new Promise((resolve) => setTimeout(resolve, 0));

			completed += 1;
			if (onProgress) {
				const percent = Math.round((completed / total) * 100);
				onProgress({ progress: percent });
			}
		} catch (error) {
			console.error("Error processing file:", file.name, error);
			toast.error(`Failed to process ${file.name}`);
			URL.revokeObjectURL(url);
		}
	}

	return processedAssets;
}

export const getMediaDuration = ({ file }: { file: File }): Promise<number> => {
	return new Promise((resolve, reject) => {
		const element = document.createElement(
			file.type.startsWith("video/") ? "video" : "audio",
		) as HTMLVideoElement;
		const objectUrl = URL.createObjectURL(file);

		element.addEventListener("loadedmetadata", () => {
			resolve(element.duration);
			URL.revokeObjectURL(objectUrl);
			element.remove();
		});

		element.addEventListener("error", () => {
			reject(new Error("Could not load media"));
			URL.revokeObjectURL(objectUrl);
			element.remove();
		});

		element.src = objectUrl;
		element.load();
	});
};
