import type {
	CodecBackendExtension,
	CodecBackendId,
	CodecBackendServices,
	CodecCapabilities,
	CodecExportVideoCacheSession,
	CodecProtocolDescriptor,
	CodecSession,
	CodecTerminalError,
	CodecVideoCacheService,
	CompositorService,
	DecodedFrame,
	MediaSource,
	RimeCutFeatureModule,
	RimeCutPlatform,
} from "@rimecut/api";
import {
	CODEC_BACKEND_API_VERSION,
	CodecBackendFailure,
	isCodecErrorCode,
	isCompatibleCodecProtocol,
	resolveCodecProtocol,
} from "@rimecut/api";
import { DispatchingMediaPipeline } from "@/lib/plugins/media-pipeline";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { VideoCacheTexturePipeline } from "@/lib/plugins/texture-pipeline";
import { decodingSampler } from "@/lib/status-bar/raf-sampler";
import { getGpuMemoryBudget } from "@/services/video-cache/gpu-budget";
import { validateCodecSource } from "@/services/video-cache/source-admission";
import { nativeCompositor } from "../shims/native-compositor";
import { writeToTemp } from "../shims/native-file-source";
import {
	retainedProbeRegistry,
	type RetainedProbeClaim,
} from "../shims/native-probe-registry";
import { invokeCommand } from "../tauri/commands";
import {
	NATIVE_CODEC_PROTOCOL_MAJOR,
	NATIVE_CODEC_PROTOCOL_VERSION,
} from "../tauri/native-codec-protocol.generated";
import { nativeMediaPath } from "../tauri/native-media-path";
import {
	getNativePluginStatus,
	invokeNative,
	invokeNativeBinary,
	type NativePluginStatus,
} from "../tauri/native-plugin";

export {
	getNativePluginStatus,
	invokeNative,
	invokeNativeBinary,
	type NativePluginStatus,
};

export function invokeNativeGpuProgram(
	pluginId: string,
	operation: string,
	namespace: string,
	buffers: readonly string[],
	surfaceId?: string | null,
): Promise<void> {
	return invokeCommand("native_plugin_invoke_d3d12_program", {
		pluginId,
		operation,
		namespace: surfaceId ? `${surfaceId}${namespace}` : namespace,
		buffers,
	});
}

export function getHostPlatform(): RimeCutPlatform {
	return getCurrentPlatform();
}

export function getHostGpuMemoryBudget(): number {
	return getGpuMemoryBudget();
}

export function validateNativeMediaSource(
	source: MediaSource,
	trackCount: number,
): Promise<void> {
	return validateCodecSource(source, trackCount);
}

export function recordDecodedFrameSample(): void {
	decodingSampler.tick();
}

export function resolveNativeMediaPath(path: string): string {
	return nativeMediaPath(path);
}

export function allowNativeMediaPath(path: string): Promise<void> {
	return invokeCommand("media_allow_path", { path: nativeMediaPath(path) });
}

export function stageFileToTemp(file: File): Promise<string> {
	return writeToTemp(file);
}

export function claimRetainedMediaProbe(
	nativePath: string,
): RetainedProbeClaim | null {
	return retainedProbeRegistry.claim(nativePath);
}

export function clearRetainedMediaProbes(): Promise<void> {
	return retainedProbeRegistry.clear();
}

export function releaseGpuTexture(
	id: string,
	retainImage?: boolean,
): Promise<void> {
	return invokeCommand("gpu_release_texture", { id, retainImage });
}

export function setGpuAnalysisLuma(
	mediaIds: readonly string[],
	enabled: boolean,
): Promise<boolean> {
	return invokeCommand<boolean>("gpu_set_analysis_luma", { mediaIds, enabled });
}

export interface NativePlaybackPublicationPicture {
	readonly textureId: string;
	readonly width: number;
	readonly height: number;
	readonly timestamp: number;
	readonly sampleIndex?: number;
}

export async function publishGpuPlaybackTextures(
	instanceNamespace: string,
	pictures: readonly (NativePlaybackPublicationPicture | null | undefined)[],
): Promise<void> {
	const results = await Promise.allSettled(
		pictures
			.filter(
				(picture): picture is NativePlaybackPublicationPicture =>
					picture !== null && picture !== undefined,
			)
			.map((picture) =>
				invokeCommand("gpu_run_program_passes", {
					submission: {
						instanceKey: instanceNamespace,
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
	if (failures.length > 0) {
		throw new AggregateError(
			failures,
			"native playback pair publication failed",
		);
	}
}

export function decodeNativeExportFrame<T = unknown>(
	mediaId: string,
	timeSecs: number,
	pluginId?: string,
	sequential?: boolean,
): Promise<T> {
	return invokeCommand<T>("headless_export_decode_frame", {
		mediaId,
		timeSecs,
		...(pluginId ? { pluginId } : {}),
		...(sequential ? { sequential: true } : {}),
	});
}

export interface CreateNativeCodecHostServicesOptions {
	readonly backendId?: string;
	readonly videoCache: CodecVideoCacheService;
	readonly session?: CodecSession;
	createExportVideoCache?(context: {
		readonly jobId: string;
	}): CodecExportVideoCacheSession;
}

export function createNativeCodecHostServices({
	backendId = "native",
	videoCache,
	session,
	createExportVideoCache,
}: CreateNativeCodecHostServicesOptions): CodecBackendServices {
	const texture = new VideoCacheTexturePipeline(videoCache);
	const media = new DispatchingMediaPipeline(backendId, injectionDispatcher);
	const compositor = nativeCompositor as unknown as CompositorService;
	return {
		texture,
		media,
		compositor,
		videoCache,
		session,
		createExportVideoCache,
	};
}

export interface NativeHostFeatureOptions {
	readonly id: string;
	readonly name: string;
	readonly providerId: string;
	readonly gpuProviderId?: string;
	readonly backendId?: CodecBackendId;
	readonly nativePluginId?: string;
	readonly label?: string;
	readonly statusLabel?: string;
	readonly requiredProtocolCapabilities?: readonly string[];
	readonly videoCache?: CodecVideoCacheService;
	readonly session?: CodecSession;
	createExportVideoCache?(context: {
		readonly jobId: string;
	}): CodecExportVideoCacheSession;
}

export function assertNativeOperationAvailable(
	capabilities: Pick<CodecCapabilities, "decode" | "encode"> & {
		readonly protocolVersion: number;
		readonly protocol?: CodecProtocolDescriptor;
	},
	operation: "decode" | "encode",
	requiredProtocolCapabilities: readonly string[] = [],
	allowUnavailableForInitialization = false,
): void {
	if (
		!isCompatibleCodecProtocol(
			capabilities,
			NATIVE_CODEC_PROTOCOL_MAJOR,
			requiredProtocolCapabilities,
		)
	) {
		const resolved = resolveCodecProtocol(capabilities);
		const missing = requiredProtocolCapabilities.filter(
			(cap) => !resolved.capabilities.includes(cap),
		);
		const detail =
			resolved.major !== NATIVE_CODEC_PROTOCOL_VERSION
				? `native codec protocol ${resolved.major}.${resolved.minor} is incompatible with host major ${NATIVE_CODEC_PROTOCOL_MAJOR}; rebuild the native codec plugin`
				: `native codec protocol ${resolved.major}.${resolved.minor} is missing required capability flags: ${missing.join(", ")}`;
		throw new CodecBackendFailure({
			code: "abi-mismatch",
			recoverable: false,
			platformDetail: detail,
		});
	}
	if (capabilities[operation].available || allowUnavailableForInitialization)
		return;
	throw new CodecBackendFailure({
		code:
			operation === "encode"
				? "native-video-export-unavailable"
				: "native-media-unavailable",
		recoverable: false,
		platformDetail: `${operation} is unavailable for native codec provider`,
	});
}

const emptyVideoCache: CodecVideoCacheService = {
	attach() {},
	clearAll() {},
	clearVideo() {},
	cancelPendingSeeks() {},
	setPlaybackActive() {},
	setScrubbing() {},
	subscribe: () => () => {},
	releaseSourceOwner() {},
	hasPendingSeek: () => false,
	getFrameAt: async () => null,
	getExactFrameAt: async () => null,
	getCurrentFrame: () => null,
	getDualFrameAtSync: () => null as DecodedFrame | null,
	hasSecondaryTrack: () => false,
};

export function createNativeHostFeature({
	id,
	name,
	providerId,
	gpuProviderId,
	backendId = "native",
	nativePluginId = "native-codec",
	label,
	statusLabel,
	requiredProtocolCapabilities = [],
	videoCache = emptyVideoCache,
	session,
	createExportVideoCache,
}: NativeHostFeatureOptions): RimeCutFeatureModule {
	const services = createNativeCodecHostServices({
		backendId,
		videoCache,
		session,
		createExportVideoCache,
	});
	let capabilities: CodecCapabilities | null = null;
	const probeCapabilities = async (
		force = false,
	): Promise<CodecCapabilities> => {
		const status = await getNativePluginStatus(nativePluginId);
		if (!status.loaded) {
			const detail = status.error ?? `${nativePluginId} plugin is not loaded`;
			throw new CodecBackendFailure({
				code: /abi|entry symbol|rimecut_native_plugin/i.test(detail)
					? "abi-mismatch"
					: "plugin-not-loaded",
				recoverable: false,
				platformDetail: detail,
			});
		}
		try {
			const stalePreGpuInit =
				capabilities !== null &&
				capabilities.platform === "windows" &&
				capabilities.decode.available &&
				capabilities.decode.gpuInterop === "none";
			if (force || capabilities === null || stalePreGpuInit) {
				capabilities = await invokeNative<CodecCapabilities>(
					nativePluginId,
					"codec_capabilities",
				);
			}
			return capabilities;
		} catch (error) {
			throw new CodecBackendFailure(toTerminalError(error));
		}
	};
	const backend: CodecBackendExtension = {
		id: backendId,
		providerId,
		gpuProviderId: gpuProviderId ?? providerId,
		nativePluginId,
		binding: "native",
		label: label ?? name,
		apiVersion: CODEC_BACKEND_API_VERSION,
		async activate(context) {
			capabilities = await probeCapabilities();
			if (context.operation === "decode") {
				assertNativeOperationAvailable(
					capabilities,
					context.operation,
					requiredProtocolCapabilities,
				);
				await nativeCompositor.resumePreviewSession(videoCache);
				videoCache.resumeSessions?.();
				await nativeCompositor.ensurePreviewTransport();
				capabilities = await probeCapabilities(true);
			} else {
				assertNativeOperationAvailable(
					capabilities,
					context.operation,
					requiredProtocolCapabilities,
					capabilities.platform === "windows",
				);
				await nativeCompositor.ensureGpuReady();
				capabilities = await probeCapabilities(true);
				assertNativeOperationAvailable(
					capabilities,
					context.operation,
					requiredProtocolCapabilities,
				);
			}
		},
		async deactivate(context) {
			if (nativeCompositor.isExportActive()) {
				throw new CodecBackendFailure({
					code: "runtime-initialization-failed",
					recoverable: false,
					platformDetail:
						"cannot switch the native codec backend while an export owns the GPU session",
				});
			}
			if (context.operation !== "decode") return;
			await nativeCompositor.drainPreviewSession(videoCache);
			nativeCompositor.bindPreviewVideoCache(null);
			await nativeCompositor.releaseSessionResources();
		},
		capabilities: () => probeCapabilities(),
		diagnostics: () =>
			invokeNative<Readonly<Record<string, unknown>>>(
				nativePluginId,
				"codec_diagnostics",
			),
		services,
	};
	return {
		id,
		name,
		getProviders: () => [
			{
				providerId,
				capability: "runtime.media.codec/v1",
				implementation: backend,
				source: "manifest",
			},
		],
		getHandlers() {
			if (!statusLabel) return [];
			return [
				{
					featureId: id,
					point: "ui.statusBar" as const,
					handle: () => statusLabel,
				},
			];
		},
	};
}

function toTerminalError(error: unknown): CodecTerminalError {
	if (error instanceof CodecBackendFailure) return error.terminal;
	const detail = error instanceof Error ? error.message : String(error);
	const start = detail.indexOf("{");
	const end = detail.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try {
			const parsed = JSON.parse(detail.slice(start, end + 1)) as Record<
				string,
				unknown
			>;
			if (isCodecErrorCode(parsed.code)) {
				return {
					code: parsed.code,
					recoverable: parsed.recoverable === true,
					platformDetail:
						typeof parsed.platformDetail === "string"
							? parsed.platformDetail
							: detail,
				};
			}
		} catch {
			// Fall through to the host-level classification below.
		}
	}
	return {
		code: detail.includes("not loaded")
			? "plugin-not-loaded"
			: "runtime-initialization-failed",
		recoverable: false,
		platformDetail: detail,
	};
}
