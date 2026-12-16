import type { MediaAsset } from "./types";

export function usesX5SourceGamma22(asset: MediaAsset | undefined): boolean {
	if (!asset) return false;
	const device = asset.panoramic?.sourceDevice;
	if (device ? device !== "insta360" : !/\.insv$/i.test(asset.name))
		return false;
	const model: unknown = asset.gyro?.cameraModel ?? asset.gps?.cameraModel;
	return (
		typeof model === "string" && /^(?:insta360\s*)?x5$/i.test(model.trim())
	);
}

/** The X5 WebCodecs output whose browser upload applies the sRGB curve. */
export function needsGamma22UploadInverse(frame: VideoFrame): boolean {
	const color = frame.colorSpace;
	return (
		(frame.format === "NV12" || frame.format === "I420") &&
		color.fullRange === true &&
		color.matrix === "bt709" &&
		color.primaries === "bt709" &&
		color.transfer === null
	);
}
