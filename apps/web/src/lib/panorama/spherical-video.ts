import type { MediaSource } from "@rimecut/api";
import { isEquirectangularMp4Movie } from "rimecut-wasm";
import { createSourceReader } from "@/lib/media/source-reader";

const MAX_MOVIE_BOX_BYTES = 32 * 1024 * 1024;
const MAX_TOP_LEVEL_BOXES = 256;
const MOOV = 0x6d6f6f76;
const projections = new WeakMap<MediaSource, Promise<boolean>>();

/** Confirm spherical projection without loading the media payload. */
export function hasEquirectangularVideoMetadata(
	source: MediaSource,
): Promise<boolean> {
	let projection = projections.get(source);
	if (!projection) {
		projection = readEquirectangularMp4Metadata(source).catch(() => false);
		projections.set(source, projection);
	}
	return projection;
}

async function readEquirectangularMp4Metadata(source: MediaSource) {
	const reader = createSourceReader(source);
	const length = await reader.getSize();
	let offset = 0;
	for (
		let index = 0;
		index < MAX_TOP_LEVEL_BOXES && offset + 8 <= length;
		index++
	) {
		const data = await reader.read(offset, Math.min(length, offset + 16));
		if (data.byteLength < 8) return false;
		const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
		const size32 = header.getUint32(0);
		const headerSize = size32 === 1 ? 16 : 8;
		if (data.byteLength < headerSize) return false;
		const size =
			size32 === 0
				? length - offset
				: size32 === 1
					? Number(header.getBigUint64(8))
					: size32;
		if (
			!Number.isSafeInteger(size) ||
			size < headerSize ||
			size > length - offset
		) {
			return false;
		}
		if (header.getUint32(4) === MOOV) {
			if (size > MAX_MOVIE_BOX_BYTES) return false;
			const payload = await reader.read(offset + headerSize, offset + size);
			return (
				payload.byteLength === size - headerSize &&
				isEquirectangularMp4Movie(payload)
			);
		}
		offset += size;
	}
	return false;
}
