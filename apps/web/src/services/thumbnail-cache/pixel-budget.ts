import { CodecByteBudget } from "@rimecut/api/shared";

export const THUMBNAIL_ATLAS_PIXEL_BYTES = 8 * 1024 * 1024;
export const THUMBNAIL_COLD_PIXEL_BYTES = 24 * 1024 * 1024;

// Cover opaque 8K UHD and 8192 × 4096 ERP frames at four bytes per coded pixel.
const THUMBNAIL_DECODED_FRAME_BYTES = 128 * 1024 * 1024;

export function reserveThumbnailPixels() {
	const pixels = new CodecByteBudget(THUMBNAIL_COLD_PIXEL_BYTES);
	const decoded = new CodecByteBudget(THUMBNAIL_DECODED_FRAME_BYTES, 1);
	return (bytes: number, kind?: "decoded-frame") => {
		if (kind === "decoded-frame") {
			const release = bytes > 0 ? decoded.reserve(bytes) : null;
			if (!release) {
				throw new Error(
					`[thumbnail-cache] decoded frame budget exceeded (${bytes} B; one frame up to ${THUMBNAIL_DECODED_FRAME_BYTES} B)`,
				);
			}
			return release;
		}
		const release = pixels.reserve(bytes);
		if (!release) {
			throw new Error(
				`[thumbnail-cache] cold pixel budget exceeded (${pixels.usedBytes} + ${bytes} B; limit ${THUMBNAIL_COLD_PIXEL_BYTES} B)`,
			);
		}
		return release;
	};
}
