/**
 * `@rimecut/provider-web-codec` — public default provider for
 * `runtime.media.codec/v1` backed by WebCodecs. The Web adapter shipped
 * with the browser handles decode + encode, so this provider only
 * declares platform capabilities and lets the host wire the actual
 * media pipeline. Native providers can override per platform through
 * the capability registry (§5.2, §7.4).
 *
 * This package also owns the public `runtime.gpu.device/v1` provider
 * (`org.rimecut.web-gpu`): codec and GPU form one atomic pairing —
 * `gpuBinding` compatibility tags must agree whenever both capabilities
 * are selected together (#16 decision 1.1). Splitting them across
 * packages would reintroduce cross-package coordination for a pair the
 * resolver must always resolve as a unit.
 */
import type {
	CapabilityProvider,
	CodecBackendExtension,
	RimeCutFeatureModule,
	RimeCutPlatform,
} from "@rimecut/api";
import {
	CODEC_BACKEND_API_VERSION,
	NATIVE_CODEC_PROTOCOL_MAJOR,
} from "@rimecut/api/plugin";
import type { RuntimeProviderFactory } from "@rimecut/api/headless/host";

export const WEB_CODEC_PROVIDER_ID = "org.rimecut.web-codec";
export const WEB_GPU_PROVIDER_ID = "org.rimecut.web-gpu";
export const GPU_DEVICE_CAPABILITY = "runtime.gpu.device/v1";

export function buildWebCodecBackend(
	platform: RimeCutPlatform,
): CodecBackendExtension {
	return {
		id: "web",
		providerId: WEB_CODEC_PROVIDER_ID,
		gpuProviderId: WEB_GPU_PROVIDER_ID,
		binding: "web",
		apiVersion: CODEC_BACKEND_API_VERSION,
		capabilities: () => ({
			protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
			protocol: {
				major: NATIVE_CODEC_PROTOCOL_MAJOR,
				minor: 1,
				capabilities: ["exact-decode", "sequential-decode"],
			},
			platform,
			decode: {
				available: true,
				codecs: ["h264", "hevc", "prores"],
				sourceKinds:
					platform === "web"
						? ["file"]
						: ["file", "native-path", "app-container-path", "content-uri"],
				gpuInterop: "none",
				dualTrack: true,
				path: "WebCodecs / TurboRes ProRes WASM CPU",
			},
			encode: {
				available: true,
				codecs: ["h264", "hevc"],
				containers: ["mp4"],
				audioMux: true,
				gpuInput: true,
				path: "WebCodecs",
			},
		}),
	};
}

export function createWebCodecProviderFactory(
	platform: RimeCutPlatform,
): RuntimeProviderFactory<CodecBackendExtension> {
	return {
		descriptor: {
			providerId: WEB_CODEC_PROVIDER_ID,
			capability: "runtime.media.codec/v1",
			capabilityVersion: "v1",
			priority: "fallback",
			platforms: ["web", "macos", "windows", "linux", "ios", "android"],
			compatibility: {
				codecHandle: "webcodecs-videoframe",
				gpuBinding: "web",
			},
		},
		async acquire() {
			return {
				descriptor: this.descriptor,
				implementation: buildWebCodecBackend(platform),
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {},
			};
		},
	};
}

/**
 * Public GPU device provider. Like the codec factory above it declares
 * capability metadata only; the host owns the concrete `GpuContext`.
 * The `gpuBinding: "web"` tag pairs it with `org.rimecut.web-codec`
 * whenever both capabilities are selected in one provider set.
 */
export function createWebGpuProviderFactory(): RuntimeProviderFactory<null> {
	return {
		descriptor: {
			providerId: WEB_GPU_PROVIDER_ID,
			capability: GPU_DEVICE_CAPABILITY,
			capabilityVersion: "v1",
			priority: "fallback",
			platforms: ["web", "macos", "windows", "linux", "ios", "android"],
			compatibility: { gpuBinding: "web" },
		},
		async acquire() {
			return {
				descriptor: this.descriptor,
				implementation: null,
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {},
			};
		},
	};
}

export function createWebCodecProviderModule(
	platform: RimeCutPlatform,
): RimeCutFeatureModule {
	const backend = buildWebCodecBackend(platform);
	return {
		id: WEB_CODEC_PROVIDER_ID,
		name: "RimeCut Web Codec Provider",
		getHandlers: () => [],
		getProviders: (): readonly CapabilityProvider[] => [
			{
				providerId: WEB_CODEC_PROVIDER_ID,
				capability: "runtime.media.codec/v1",
				implementation: backend,
				source: "manifest",
			},
			{
				providerId: WEB_GPU_PROVIDER_ID,
				capability: GPU_DEVICE_CAPABILITY,
				implementation: null,
				source: "manifest",
			},
		],
	};
}

export default createWebCodecProviderModule;
