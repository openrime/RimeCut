import type {
	CodecBackendExtension,
	CodecCapabilities,
	CodecTerminalError,
	CompositorService,
	RimeCutFeatureModule,
} from "@rimecut/api";
import {
	CODEC_BACKEND_API_VERSION,
	CodecBackendFailure,
	isCodecErrorCode,
} from "@rimecut/api";
import { DispatchingMediaPipeline } from "@/lib/plugins/media-pipeline";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { VideoCacheTexturePipeline } from "@/lib/plugins/texture-pipeline";
import { nativeCompositor } from "../shims/native-compositor";
import { videoCache } from "../shims/native-video-cache";
import { getNativePluginStatus, invokeNative } from "../tauri/native-plugin";
import { NATIVE_CODEC_PROTOCOL_VERSION } from "../tauri/native-codec-protocol.generated";
import { invokeCommand } from "../tauri/commands";
export { invokeNative, invokeNativeBinary } from "../tauri/native-plugin";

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

export interface NativeHostFeatureOptions {
	readonly id: string;
	readonly name: string;
	readonly providerId: string;
	readonly statusLabel?: string;
}

export function assertNativeOperationAvailable(
	capabilities: Pick<CodecCapabilities, "decode" | "encode"> & {
		readonly protocolVersion: number;
	},
	operation: "decode" | "encode",
): void {
	if (capabilities.protocolVersion !== NATIVE_CODEC_PROTOCOL_VERSION) {
		throw new CodecBackendFailure({
			code: "abi-mismatch",
			recoverable: false,
			platformDetail: `native codec protocol ${capabilities.protocolVersion} does not match host ${NATIVE_CODEC_PROTOCOL_VERSION}; rebuild the native codec plugin`,
		});
	}
	if (capabilities[operation].available) return;
	throw new CodecBackendFailure({
		code:
			operation === "encode"
				? "native-video-export-unavailable"
				: "native-media-unavailable",
		recoverable: false,
		platformDetail: `${operation} is unavailable for native codec provider`,
	});
}

export function createNativeHostFeature({
	id,
	name,
	providerId,
	statusLabel,
}: NativeHostFeatureOptions): RimeCutFeatureModule {
	const texture = new VideoCacheTexturePipeline(videoCache);
	const media = new DispatchingMediaPipeline("native", injectionDispatcher);
	const compositor = nativeCompositor as unknown as CompositorService;
	let capabilities: CodecCapabilities | null = null;
	const probeCapabilities = async (
		force = false,
	): Promise<CodecCapabilities> => {
		const status = await getNativePluginStatus("native-codec");
		if (!status.loaded) {
			const detail = status.error ?? "native-codec plugin is not loaded";
			throw new CodecBackendFailure({
				code: /abi|entry symbol|rimecut_native_plugin/i.test(detail)
					? "abi-mismatch"
					: "plugin-not-loaded",
				recoverable: false,
				platformDetail: detail,
			});
		}
		try {
			// On Windows, `gpuInterop` / `dualTrack` only become true after host
			// `gpu_init` attaches the D3D11/D3D12 interop device. Avoid pinning a
			// pre-GPU-init "none" snapshot across activation.
			const stalePreGpuInit =
				capabilities !== null &&
				capabilities.platform === "windows" &&
				capabilities.decode.available &&
				capabilities.decode.gpuInterop === "none";
			if (force || capabilities === null || stalePreGpuInit) {
				capabilities = await invokeNative("native-codec", "codec_capabilities");
			}
			return capabilities;
		} catch (error) {
			throw new CodecBackendFailure(toTerminalError(error));
		}
	};
	const backend: CodecBackendExtension = {
		id: "native",
		apiVersion: CODEC_BACKEND_API_VERSION,
		async activate(context) {
			capabilities = await probeCapabilities();
			assertNativeOperationAvailable(capabilities, context.operation);
			// Only a decode activation may reopen decoder sessions. An encode
			// activation must not lift a suspension that belongs to a decode
			// switch still in flight.
			if (context.operation === "decode") {
				videoCache.resumeSessions();
				await nativeCompositor.ensurePreviewTransport();
				capabilities = await probeCapabilities(true);
			} else {
				await nativeCompositor.ensureGpuReady();
				capabilities = await probeCapabilities(true);
			}
		},
		async deactivate(context) {
			// An export still owns GPU surfaces and the encoder session, so a
			// switch under it is refused before any resource is touched.
			if (nativeCompositor.isExportActive()) {
				throw new CodecBackendFailure({
					code: "runtime-initialization-failed",
					recoverable: false,
					platformDetail:
						"cannot switch the native codec backend while an export owns the GPU session",
				});
			}
			if (context.operation !== "decode") return;
			// Await every in-flight native open/decode/close; clearAll's
			// fire-and-forget closes are not enough before the host releases
			// session textures. Unlike clearAll, this teardown keeps the open
			// gate closed until a decode activation resumes it.
			await videoCache.releaseAll({ suspend: true });
			// The formal preview compositor can live in the Worker while this
			// backend still owns native textures used by readback/capture.
			await nativeCompositor.releaseSessionResources();
		},
		capabilities: () => probeCapabilities(),
		diagnostics: () => invokeNative("native-codec", "codec_diagnostics"),
		services: { texture, media, compositor },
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
