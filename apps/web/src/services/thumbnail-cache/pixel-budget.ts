export const THUMBNAIL_ATLAS_PIXEL_BYTES = 8 * 1024 * 1024;
export const THUMBNAIL_COLD_PIXEL_BYTES = 24 * 1024 * 1024;

// Cover opaque 8K UHD and 8192 × 4096 ERP frames at four bytes per coded pixel.
const THUMBNAIL_DECODED_FRAME_BYTES = 128 * 1024 * 1024;

export function reserveThumbnailPixels() {
	let usedBytes = 0;
	let decodedFrameReserved = false;
	return (bytes: number, kind?: "decoded-frame") => {
		if (kind === "decoded-frame") {
			if (
				decodedFrameReserved ||
				!Number.isSafeInteger(bytes) ||
				bytes <= 0 ||
				bytes > THUMBNAIL_DECODED_FRAME_BYTES
			) {
				throw new Error(
					`[thumbnail-cache] decoded frame budget exceeded (${bytes} B; one frame up to ${THUMBNAIL_DECODED_FRAME_BYTES} B)`,
				);
			}
			decodedFrameReserved = true;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				decodedFrameReserved = false;
			};
		}
		if (
			!Number.isSafeInteger(bytes) ||
			bytes < 0 ||
			usedBytes + bytes > THUMBNAIL_COLD_PIXEL_BYTES
		) {
			throw new Error(
				`[thumbnail-cache] cold pixel budget exceeded (${usedBytes} + ${bytes} B; limit ${THUMBNAIL_COLD_PIXEL_BYTES} B)`,
			);
		}
		usedBytes += bytes;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			usedBytes -= bytes;
		};
	};
}
