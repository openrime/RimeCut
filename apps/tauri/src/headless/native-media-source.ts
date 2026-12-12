import type { MediaSourceDescriptor } from "@rimecut/api/headless";
import { nativeMediaPath } from "../tauri/native-media-path";

/** Undo only Tauri's Worker asset transport at the native IPC boundary. */
export function nativeMediaSource(
	source: MediaSourceDescriptor,
): MediaSourceDescriptor {
	if (source.kind !== "native-path" && source.kind !== "app-container-path")
		return source;
	const locator = nativeMediaPath(source.locator);
	return locator === source.locator ? source : { ...source, locator };
}
