export type UploadedTextureKind = "external" | "rendered" | "video-frame";

const PIXEL_COUNTER_BY_KIND: Record<UploadedTextureKind, string> = {
	external: "textureUploadPixels.external",
	rendered: "textureUploadPixels.rendered",
	"video-frame": "textureUploadPixels.videoFrame",
};

export function textureUploadPixelCounterName(
	kind: UploadedTextureKind,
): string {
	return PIXEL_COUNTER_BY_KIND[kind];
}
