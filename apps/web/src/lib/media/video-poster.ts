import { thumbnailStripCache } from "@/services/thumbnail-cache/service";
import { registerMediaAssetBackgroundTask } from "./background-processing";
import { renderThumbnailDataUrl } from "./thumbnail";
import type { MediaAsset } from "./types";
import { streamAssetThumbnails } from "@/services/thumbnail-cache/worker-client";

/** Poster pixels are decorative: registration never starts or waits for decoding. */
export function registerVideoPosterBackgroundTask({
	asset,
}: {
	asset: MediaAsset;
}): void {
	if (asset.type !== "video") return;
	const stitched = asset.panoramic?.needsStitching === true;
	const shouldRefresh =
		stitched &&
		(asset.telemetryStatus === "pending" ||
			asset.telemetryStatus === "ready") &&
		typeof asset.telemetryFingerprint === "string" &&
		asset.thumbnailTelemetryFingerprint !== asset.telemetryFingerprint;
	if (asset.thumbnailUrl && !shouldRefresh) return;
	registerMediaAssetBackgroundTask({
		asset,
		task: {
			stages: [
				{
					id: "poster",
					requiresHeadlessSession: true,
					afterTelemetry: stitched,
					async run({ signal, targetAssetId, asset, getCurrentAsset }) {
						const current = getCurrentAsset?.() ?? asset;
						if (current.panoramic?.needsStitching) {
							const thumbnailUrl = await thumbnailStripCache.stitchedCover({
								asset: { ...current, id: targetAssetId },
								signal,
							});
							return {
								thumbnailUrl,
								thumbnailTelemetryFingerprint:
									current.telemetryStatus === "ready"
										? current.telemetryFingerprint
										: undefined,
							};
						}
						for await (const event of streamAssetThumbnails({
							asset: { ...asset, id: targetAssetId },
							targetFrameCount: 1,
							frameHeight: 96,
							signal,
						})) {
							if (event.type !== "frame") continue;
							try {
								if (signal.aborted) return null;
								const { bitmap } = event;
								if (
									bitmap.width <= 0 ||
									bitmap.height <= 0 ||
									bitmap.height > 96
								) {
									throw new Error(
										"Poster Worker returned an invalid thumbnail size",
									);
								}
								// This small display encoding is the persistence boundary, not a full-frame readback.
								const thumbnailUrl = renderThumbnailDataUrl({
									width: bitmap.width,
									height: bitmap.height,
									draw: ({ context, width, height }) => {
										context.drawImage(bitmap, 0, 0, width, height);
									},
								});
								return { thumbnailUrl };
							} finally {
								event.bitmap.close();
							}
						}
						if (signal.aborted) return null;
						throw new Error("Poster Worker completed without a frame");
					},
				},
			],
		},
	});
}
