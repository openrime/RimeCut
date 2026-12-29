import type {
	AssetThumbnailSamplerContext,
	AssetThumbnailVideoSource,
	MediaSource,
} from "@rimecut/api";
import {
	getStabilizationCorrection,
	prepareBasicStabilization,
	prepareGyroFrame,
	releaseGyroSession,
} from "@rimecut/plugin-gyro-stabilizer/runtime";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "@/services/renderer/compositor/types";
import { videoCacheNativePluginId } from "../video-cache/decode-backend";
import { reserveThumbnailPixels } from "./pixel-budget";
import { validateCodecSource } from "../video-cache/source-admission";

export type ThumbnailNativeInvoke = <T>(
	pluginId: string,
	command: string,
	payload?: unknown,
) => Promise<T>;

export interface WorkerThumbnailContextOptions {
	readonly signal: AbortSignal;
	readonly namespace: string;
	readonly waitForIdle: () => Promise<void>;
	readonly backend?: "web" | "native";
	readonly nativePluginId?: string;
	readonly nativeSource?: MediaSource;
	readonly nativeInvoke?: ThumbnailNativeInvoke;
}

/** All work uses the session compositor; only this stream's namespaced resources are released. */
export function createWorkerThumbnailSamplerContext(
	options: WorkerThumbnailContextOptions,
) {
	const gyroId = `${options.namespace}gyro`;
	let stabilizationPrepared = false;
	const reservePixelBytes = reserveThumbnailPixels();
	let independentBytes = 0;
	const independentReservations: Array<() => void> = [];
	const yieldToPreview = async () => {
		options.signal.throwIfAborted();
		await options.waitForIdle();
		options.signal.throwIfAborted();
	};
	const context = {
		yieldToPreview,
		reservePixelBytes,
		...(options.backend === "native"
			? {
					openVideoSource: (source: MediaSource) =>
						openNativeSource(
							options.nativeSource ?? source,
							options,
							yieldToPreview,
							reservePixelBytes,
						),
				}
			: {}),
		async renderIndependent({ frame, textures }) {
			await yieldToPreview();
			await compositorHost.ensureGpuReady();
			await yieldToPreview();
			const descriptor = frame as unknown as FrameDescriptor;
			// Namespace uploads persist between samples. Allow for the output
			// texture, intermediates, surface/bitmap and padded readback fallback.
			const uploadBytes = (
				textures as unknown as TextureUploadDescriptor[]
			).reduce(
				(total, texture) =>
					total +
					("width" in texture
						? texture.width * texture.height * 4
						: texture.data.byteLength),
				0,
			);
			const outputRow = Math.ceil((descriptor.width * 4) / 256) * 256;
			const bytes = uploadBytes + 6 * outputRow * descriptor.height;
			if (bytes > independentBytes) {
				independentReservations.push(
					reservePixelBytes(bytes - independentBytes),
				);
				independentBytes = bytes;
			}
			const bitmap = await compositorHost.renderIndependentBitmap(
				descriptor,
				textures as unknown as TextureUploadDescriptor[],
				{
					namespace: options.namespace,
					width: descriptor.width,
					height: descriptor.height,
				},
			);
			if (options.signal.aborted) {
				if (bitmap && "close" in bitmap && typeof bitmap.close === "function")
					bitmap.close();
				options.signal.throwIfAborted();
			}
			return bitmap;
		},
		async prepareStabilization(assetId, asset, timestampUs?: number) {
			const gyro = asset.gyro as Readonly<Record<string, unknown>> | undefined;
			if (
				!gyro ||
				(!gyro.hasImu &&
					!gyro.hasQuaternions &&
					!gyro.hasCurrentOrientations &&
					!gyro.hasDeviceStabilization)
			)
				return;
			await yieldToPreview();
			if (!stabilizationPrepared) {
				// A separate pose session prevents thumbnail defaults from replacing
				// the live preview's smoothing, offset or causal fusion parameters.
				await prepareBasicStabilization(
					gyroId,
					asset,
					{ "gyro.enabled": true },
					{ sourceAssetId: assetId },
				);
				stabilizationPrepared = true;
			}
			await yieldToPreview();
			if (timestampUs !== undefined)
				await prepareGyroFrame(gyroId, timestampUs);
		},
		getStabilizationCorrection({ timestampUs, sourceDevice, targetBasis }) {
			return getStabilizationCorrection(gyroId, timestampUs, {
				readoutTimeMs: 0,
				sourceDevice,
				targetBasis,
			});
		},
	} satisfies AssetThumbnailSamplerContext;
	return {
		context,
		dispose() {
			try {
				releaseGyroSession(gyroId);
			} finally {
				try {
					compositorHost.releaseIndependentNamespace(options.namespace);
				} finally {
					for (const release of independentReservations) release();
				}
			}
		},
	};
}

interface NativeThumbnailInfo {
	readonly durationSecs: number;
	readonly videoTrackCount: number;
}

async function openNativeSource(
	source: MediaSource,
	options: WorkerThumbnailContextOptions,
	checkpoint: () => Promise<void>,
	reservePixelBytes: (bytes: number) => () => void,
): Promise<AssetThumbnailVideoSource> {
	if (!options.nativeInvoke)
		throw new Error(
			"[thumbnail-cache] native cold decode requires the Worker native plugin bridge",
		);
	if (source.kind === "file") {
		throw new Error(
			`[thumbnail-cache] native cold decode does not support ${source.kind}; an independently openable native source is required`,
		);
	}
	const invoke = options.nativeInvoke;
	const pluginId = options.nativePluginId ?? videoCacheNativePluginId();
	const mediaId = `${options.namespace}decode`;
	const close = () => invoke<void>(pluginId, "media_close", { mediaId });
	await checkpoint();
	try {
		const info = await invoke<NativeThumbnailInfo>(pluginId, "media_open", {
			mediaId,
			path: source.kind === "content-uri" ? source.uri : source.path,
		});
		await validateCodecSource(source, info.videoTrackCount);
		await checkpoint();
		if (
			!Number.isFinite(info.durationSecs) ||
			info.durationSecs < 0 ||
			!Number.isSafeInteger(info.videoTrackCount) ||
			info.videoTrackCount < 1
		) {
			throw new Error(
				"[thumbnail-cache] native cold decode returned invalid source metadata",
			);
		}
		return {
			durationSec: info.durationSecs,
			trackCount: info.videoTrackCount,
			async getSample(trackIndex, timeSecs) {
				await checkpoint();
				if (
					trackIndex !== 0 &&
					(trackIndex !== 1 || info.videoTrackCount < 2)
				) {
					throw new Error(
						`[thumbnail-cache] native cold decode has no video track ${trackIndex}`,
					);
				}
				// Native protocol v4: actual decoded PTS, never the requested seek time.
				// Protocol v4 bounds the wire payload and its decoded canvas.
				const release = reservePixelBytes(3 * 400 * 400 * 4 + 16);
				try {
					const response = await invoke<Uint8Array | number[] | ArrayBuffer>(
						pluginId,
						"media_thumbnail",
						{
							mediaId: trackIndex === 0 ? mediaId : `${mediaId}:rear`,
							timeSecs,
							keyframesOnly: true,
						},
					);
					await checkpoint();
					const bytes =
						response instanceof Uint8Array
							? response
							: new Uint8Array(response);
					if (bytes.byteLength < 16)
						throw new Error(
							"[thumbnail-cache] native thumbnail requires protocol v4 decoded PTS; rebuild the codec plugin",
						);
					const header = new DataView(
						bytes.buffer,
						bytes.byteOffset,
						bytes.byteLength,
					);
					const width = header.getUint32(0, true);
					const height = header.getUint32(4, true);
					const timestamp = header.getFloat64(8, true);
					if (
						!width ||
						!height ||
						width > 400 ||
						height > 400 ||
						!Number.isFinite(timestamp) ||
						bytes.byteLength !== 16 + width * height * 4
					) {
						throw new Error(
							"[thumbnail-cache] invalid native thumbnail dimensions/decoded PTS; rebuild the codec plugin for protocol v4",
						);
					}
					const canvas = new OffscreenCanvas(width, height);
					const drawCtx = canvas.getContext("2d");
					if (!drawCtx)
						throw new Error(
							"[thumbnail-cache] native thumbnail 2D canvas is unavailable",
						);
					const rgba =
						bytes.buffer instanceof ArrayBuffer
							? new Uint8ClampedArray(
									bytes.buffer,
									bytes.byteOffset + 16,
									bytes.byteLength - 16,
								)
							: new Uint8ClampedArray(bytes.subarray(16));
					drawCtx.putImageData(new ImageData(rgba, width, height), 0, 0);
					return {
						timestamp,
						draw: (ctx, dx, dy, dWidth, dHeight) =>
							ctx.drawImage(canvas, dx, dy, dWidth, dHeight),
						close() {
							canvas.width = 0;
							canvas.height = 0;
							release();
						},
					};
				} catch (error) {
					release();
					throw error;
				}
			},
			close,
		};
	} catch (error) {
		try {
			await close();
		} catch (closeError) {
			throw new AggregateError(
				[error, closeError],
				"[thumbnail-cache] native cold decode and session close failed",
			);
		}
		throw error;
	}
}
