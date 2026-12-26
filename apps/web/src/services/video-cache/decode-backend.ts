/**
 * Decode pipeline selection for the video cache.
 *
 * The headless document's `runtime.media.codec/v1` lock is the single
 * authority. The worker projects that lock here so the cache builds WebCodecs
 * or the native pipeline from the selection instead of inferring the backend
 * from the mere presence of a native plugin bridge.
 */

export type VideoCacheDecodeBackend = "web" | "native" | null;

/** WebCodecs provider id; any other codec provider id selects native decode. */
const WEB_CODEC_PROVIDER_ID = "org.rimecut.web-codec";

const BUILT_IN_NATIVE_CODEC_PROVIDER_IDS = new Set([
	"org.rimecut.native-windows",
	"org.rimecut.native-apple",
	"org.rimecut.native-android",
	"native-codec",
]);

const codecProviderPluginIds = new Map<string, string>();
let preference: VideoCacheDecodeBackend = null;
let activeNativePluginId: string | null = null;

export function registerCodecProviderPluginId(
	providerId: string,
	nativePluginId: string,
): void {
	if (!providerId || !nativePluginId) return;
	codecProviderPluginIds.set(providerId, nativePluginId);
}

export function clearCodecProviderPluginIds(): void {
	codecProviderPluginIds.clear();
}

export function resolveNativePluginIdForCodecProvider(
	providerId: string | null | undefined,
): string | null {
	if (typeof providerId !== "string" || providerId.length === 0) return null;
	if (providerId === WEB_CODEC_PROVIDER_ID) return null;
	const registered = codecProviderPluginIds.get(providerId);
	if (registered) return registered;
	if (BUILT_IN_NATIVE_CODEC_PROVIDER_IDS.has(providerId)) {
		return "native-codec";
	}
	return providerId;
}

/** Pipeline a codec provider selection implies, or `null` when unknown. */
export function decodeBackendForCodecProvider(
	providerId: string | null | undefined,
): VideoCacheDecodeBackend {
	if (typeof providerId !== "string") return null;
	return providerId === WEB_CODEC_PROVIDER_ID ? "web" : "native";
}

export function videoCacheDecodeBackend(): VideoCacheDecodeBackend {
	return preference;
}

export function videoCacheNativePluginId(): string {
	return activeNativePluginId ?? "native-codec";
}

/** Store a new selection. Returns whether the value changed. */
export function assignVideoCacheDecodeBackend(
	next: VideoCacheDecodeBackend,
	nativePluginId?: string | null,
): boolean {
	const nextPluginId =
		next === "native"
			? (nativePluginId ?? activeNativePluginId ?? "native-codec")
			: null;
	if (preference === next && activeNativePluginId === nextPluginId) {
		return false;
	}
	preference = next;
	activeNativePluginId = nextPluginId;
	return true;
}

/**
 * Whether a selection change must rebuild the pipelines.
 *
 * The first projection of a known selection (`null → web|native`) happens
 * while the session is already warming up; rebuilding there drops live
 * pipelines that the caller is about to use. Only a change between two known
 * backends (including switching between two distinct native codec plugins, or
 * a known backend losing its selection) changes what was built.
 */
export function shouldRebuildPipelines(
	previous: VideoCacheDecodeBackend,
	next: VideoCacheDecodeBackend,
	previousNativePluginId?: string | null,
	nextNativePluginId?: string | null,
): boolean {
	if (previous === null) return false;
	if (previous !== next) return true;
	if (
		previous === "native" &&
		next === "native" &&
		previousNativePluginId !== undefined &&
		nextNativePluginId !== undefined &&
		previousNativePluginId !== nextNativePluginId
	) {
		return true;
	}
	return false;
}
