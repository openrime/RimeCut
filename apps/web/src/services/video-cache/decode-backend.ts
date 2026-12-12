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

let preference: VideoCacheDecodeBackend = null;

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

/** Store a new selection. Returns whether the value changed. */
export function assignVideoCacheDecodeBackend(
	next: VideoCacheDecodeBackend,
): boolean {
	if (preference === next) return false;
	preference = next;
	return true;
}

/**
 * Whether a selection change must rebuild the pipelines.
 *
 * The first projection of a known selection (`null → web|native`) happens
 * while the session is already warming up; rebuilding there drops live
 * pipelines that the caller is about to use. Only a change between two known
 * backends (or a known backend losing its selection) changes what was built.
 */
export function shouldRebuildPipelines(
	previous: VideoCacheDecodeBackend,
	next: VideoCacheDecodeBackend,
): boolean {
	return previous !== null && previous !== next;
}
