import { nativeCodecProviderId } from "../../../web/src/lib/project/provider-migration";
import type { RuntimeProviderFactory } from "@rimecut/api/headless/host";
import type { RimeCutPlatform } from "@rimecut/api";
import {
	releaseNativeProducers,
	resumeNativeProducers,
} from "../../../web/src/services/video-cache/native-producer";
import {
	videoCache,
	setVideoCacheDecodeBackend,
} from "../../../web/src/services/video-cache/service";

/** Worker resources remain owned by the live Session and its lease generation. */
export function createRuntimeProviderFactories(
	platform: RimeCutPlatform,
): RuntimeProviderFactory[] {
	const nativeId = nativeCodecProviderId(platform);
	let owner: string | null = null;
	const current = new Map<string, symbol>();
	const reservations = new Set<symbol>();
	return (nativeId ? ["web", "native"] : ["web"]).flatMap((binding) =>
		["runtime.media.codec/v1", "runtime.gpu.device/v1"].map((capability) => ({
			descriptor: {
				capability,
				providerId:
					binding === "native"
						? (nativeId as string)
						: capability === "runtime.media.codec/v1"
							? "org.rimecut.web-codec"
							: "org.rimecut.web-gpu",
				capabilityVersion: "v1",
				priority: "fallback" as const,
				platforms: [platform],
				compatibility: { gpuBinding: binding },
			},
			async acquire({ sessionId }) {
				if (owner !== null && owner !== sessionId)
					throw new Error("runtime resources are owned by another session");
				owner = sessionId;
				const token = Symbol();
				reservations.add(token);
				let disposed = false;
				const drain = async () => {
					if (
						current.get(capability) === token &&
						capability === "runtime.media.codec/v1"
					) {
						try {
							await releaseNativeProducers();
						} finally {
							videoCache.clearAll();
						}
					}
				};
				return {
					descriptor: this.descriptor,
					implementation: {},
					async activate() {
						if (disposed) throw new Error("runtime lease is disposed");
						if (owner !== null && owner !== sessionId)
							throw new Error("runtime resources are owned by another session");
						owner = sessionId;
						current.set(capability, token);
						if (capability === "runtime.media.codec/v1") {
							setVideoCacheDecodeBackend(binding as "web" | "native");
							resumeNativeProducers();
						}
					},
					drain,
					async deactivate() {
						await drain();
						if (current.get(capability) === token) current.delete(capability);
					},
					async dispose() {
						if (disposed) return;
						if (current.get(capability) === token) {
							if (capability === "runtime.media.codec/v1")
								await releaseNativeProducers();
							current.delete(capability);
						}
						disposed = true;
						reservations.delete(token);
						if (
							owner === sessionId &&
							current.size === 0 &&
							reservations.size === 0
						)
							owner = null;
					},
				};
			},
		})),
	);
}
