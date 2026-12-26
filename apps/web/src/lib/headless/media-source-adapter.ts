import type {
	ProjectMediaSource,
	MediaSourceDescriptor,
} from "@rimecut/api/headless";
import type { MediaAsset } from "@/lib/media/types";
import { portableMediaMetadata } from "./portable-media-metadata";

export function mediaAssetToProjectSource(
	projectId: string,
	asset: MediaAsset,
): ProjectMediaSource {
	const descriptor = mediaAssetToRenderSourceDescriptor(projectId, asset);
	return { version: 1, kind: descriptor.kind, locator: descriptor.locator };
}

/**
 * Lightweight render-request media source descriptor without cloning large
 * telemetry blobs (`gyro`, `panoramic`, `gps`), which are already synchronized
 * to the Session via `openMedia` / `updateMediaMetadata`.
 */
export function mediaAssetToRenderSourceDescriptor(
	projectId: string,
	asset: MediaAsset,
	workerLocator?: string,
): MediaSourceDescriptor {
	switch (asset.source.kind) {
		case "file":
			return {
				mediaId: asset.id,
				kind: "pool",
				locator: `${projectId}/${asset.id}`,
				mimeType: asset.source.file.type || undefined,
			};
		case "native-path":
		case "app-container-path":
			return {
				mediaId: asset.id,
				kind: asset.source.kind,
				locator: workerLocator ?? asset.source.path,
			};
		case "content-uri":
			return {
				mediaId: asset.id,
				kind: "content-uri",
				locator: asset.source.uri,
				mimeType: asset.source.mimeType,
			};
		default: {
			const unhandled: never = asset.source;
			throw new TypeError(
				`Unsupported media source: ${JSON.stringify(unhandled)}`,
			);
		}
	}
}

export function mediaAssetToDescriptor(
	projectId: string,
	asset: MediaAsset,
	workerLocator?: string,
): MediaSourceDescriptor {
	return {
		...mediaAssetToRenderSourceDescriptor(projectId, asset, workerLocator),
		telemetry: portableMediaMetadata(asset),
	};
}
