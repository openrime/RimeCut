/**
 * Streaming ZIP writer for `.rimt` template archives.
 *
 * JSZip materializes every input Blob through `FileReader.readAsArrayBuffer`
 * (lib/utils.js `prepareContent`) and accumulates the whole archive in the JS
 * heap, with no ZIP64 support on the write side (`decToHex(offset, 4)`).
 * Packaging media that exceeds the engine's allocation budget crashes, and
 * archives over 4 GiB are silently truncated. This writer emits the archive
 * in a single forward pass:
 *
 * - STORE method only — packaged media is already-encoded MP4/audio or tiny
 *   JSON/ thumbnails; DEFLATE would add a dependency for no size win.
 * - Data descriptors (general-purpose bit 3): entry sizes/CRC are unknown
 *   until the bytes have flowed, so local headers carry zeros and the real
 *   values trail the data. This also removes any need to know the entry size
 *   up front.
 * - ZIP64 (extra field 0x0001, EOCD64) whenever a value does not fit the
 *   32-bit fields.
 * - The reader is JSZip (`importTemplate`): it resolves entry data from the
 *   central directory (zipEntry.js skips the local header), so descriptors
 *   are ignored and ZIP64 entries load through `parseZIP64ExtraField`.
 */

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

/** Incremental CRC-32 over `chunk`; feed the returned value into the next
 * call, then invert with `finishCrc32`. Start with `0xffffffff`. */
export function updateCrc32(crc: number, chunk: Uint8Array): number {
	let c = crc;
	for (let i = 0; i < chunk.length; i++) {
		c = (c >>> 8) ^ CRC_TABLE[(c ^ chunk[i]) & 0xff];
	}
	return c >>> 0;
}

export function finishCrc32(crc: number): number {
	return (crc ^ 0xffffffff) >>> 0;
}

/** Sink receiving the archive bytes strictly in order. */
export interface ZipByteSink {
	write(chunk: Uint8Array): Promise<void>;
}

interface CentralRecord {
	nameBytes: Uint8Array;
	crc32: number;
	compressedSize: number;
	uncompressedSize: number;
	localHeaderOffset: number;
}

export class StreamingZipWriter {
	private offset = 0;
	private readonly entries: CentralRecord[] = [];
	private current: {
		record: CentralRecord;
		crc: number;
		size: number;
		ended: boolean;
	} | null = null;

	constructor(private readonly sink: ZipByteSink) {}

	/** Opens a new STORE entry; only one entry may be open at a time. */
	async writeFile(
		name: string,
		chunks: AsyncIterable<Uint8Array>,
	): Promise<void> {
		if (this.current) throw new Error("Previous zip entry is still open");
		const nameBytes = encodeName(name);
		const localHeaderOffset = this.offset;
		// [fixed 30B header][name][ZIP64 extra with zeroed 64-bit placeholders]
		const local = buildLocalHeader(nameBytes.byteLength);
		await this.sink.write(local);
		await this.sink.write(nameBytes);
		await this.sink.write(buildLocalZip64Extra());
		this.offset += local.byteLength + nameBytes.byteLength + 20;

		let crc = 0xffffffff;
		let size = 0;
		for await (const chunk of chunks) {
			if (chunk.byteLength === 0) continue;
			await this.sink.write(chunk);
			crc = updateCrc32(crc, chunk);
			size += chunk.byteLength;
			this.offset += chunk.byteLength;
		}

		const crc32 = finishCrc32(crc);
		const descriptor = buildDataDescriptor(crc32, size);
		await this.sink.write(descriptor);
		this.offset += descriptor.byteLength;
		this.entries.push({
			nameBytes,
			crc32,
			compressedSize: size,
			uncompressedSize: size,
			localHeaderOffset,
		});
	}

	/** Convenience for small entries whose bytes are already in hand. */
	async writeBytes(name: string, bytes: Uint8Array): Promise<void> {
		async function* single(): AsyncGenerator<Uint8Array> {
			yield bytes;
		}
		await this.writeFile(name, single());
	}

	/** Emits the central directory and end-of-central-directory records. */
	async close(): Promise<void> {
		if (this.current) throw new Error("Cannot close zip with an open entry");
		const centralStart = this.offset;
		for (const entry of this.entries) {
			const record = buildCentralRecord(entry);
			await this.sink.write(record);
			this.offset += record.byteLength;
		}
		const centralSize = this.offset - centralStart;
		const end = buildEndOfCentralDirectory({
			entryCount: this.entries.length,
			centralDirectorySize: centralSize,
			centralDirectoryOffset: centralStart,
		});
		await this.sink.write(end);
	}
}

function encodeName(name: string): Uint8Array {
	return new TextEncoder().encode(name);
}

/** Values at or above this must move into ZIP64 64-bit fields. */
export const ZIP64_THRESHOLD = 0xffffffff;

/** Local file header with general-purpose bit 3 (data descriptor) and bit 11
 * (UTF-8 name), method STORE, zeroed CRC/sizes, and a ZIP64 extra field with
 * zeroed 64-bit placeholders — the single-pass streaming layout. */
export function buildLocalHeader(nameLength: number): Uint8Array {
	// Fixed 30-byte local header; name and extra field are appended by the
	// caller (name first — APPNOTE 4.3.7 layout).
	const header = new Uint8Array(30);
	const view = new DataView(header.buffer);
	view.setUint32(0, 0x04034b50, true); // local file header signature
	view.setUint16(4, 45, true); // version needed: ZIP64
	view.setUint16(6, 0x0808, true); // bit 3 (descriptor) | bit 11 (UTF-8)
	view.setUint16(8, 0, true); // method STORE
	// 10..13: time/date, crc, sizes — zeroed; descriptor carries the truth
	view.setUint16(26, nameLength, true); // file name length
	view.setUint16(28, 20, true); // extra field length
	return header;
}

/** ZIP64 extra field for a local header: zeroed 64-bit uncompressed and
 * compressed size placeholders (bit-3 descriptor carries the real values). */
export function buildLocalZip64Extra(): Uint8Array {
	const extra = new Uint8Array(20);
	const view = new DataView(extra.buffer);
	view.setUint16(0, 0x0001, true);
	view.setUint16(2, 16, true);
	// 4..19: zeroed 64-bit size placeholders
	return extra;
}

/** Data descriptor trailing the entry data; ZIP64 form once the size needs
 * 64 bits. The entry CRC is known here — the whole entry has already flowed
 * through the sink when this is emitted. */
export function buildDataDescriptor(crc32: number, size: number): Uint8Array {
	const zip64 = size >= ZIP64_THRESHOLD;
	const descriptor = new Uint8Array(zip64 ? 24 : 16);
	const view = new DataView(descriptor.buffer);
	view.setUint32(0, 0x08074b50, true); // optional descriptor signature
	view.setUint32(4, crc32, true);
	if (zip64) {
		view.setBigUint64(8, BigInt(size), true);
		view.setBigUint64(16, BigInt(size), true);
	} else {
		view.setUint32(8, size, true);
		view.setUint32(12, size, true);
	}
	return descriptor;
}

/** Central directory record for one entry; 64-bit values that exceed the
 * 32-bit fields move into the ZIP64 extra field, leaving 0xffffffff markers. */
export function buildCentralRecord(entry: CentralRecord): Uint8Array {
	const zip64 =
		entry.uncompressedSize >= ZIP64_THRESHOLD ||
		entry.compressedSize >= ZIP64_THRESHOLD ||
		entry.localHeaderOffset >= ZIP64_THRESHOLD;
	const extraLength = zip64 ? 28 : 0;
	// [fixed 46B][name][extra] — APPNOTE 4.3.12 layout, name before extra.
	const record = new Uint8Array(46 + entry.nameBytes.length + extraLength);
	const view = new DataView(record.buffer);
	view.setUint32(0, 0x02014b50, true); // central directory signature
	view.setUint16(4, 45, true); // version made by: 4.5 (ZIP64)
	view.setUint16(6, 45, true); // version needed
	view.setUint16(8, 0x0808, true); // bit 3 | bit 11 (mirrors local header)
	view.setUint16(10, 0, true); // method STORE
	// 12..15: time/date zeroed — a fixed epoch avoids clock-dependent bytes
	view.setUint32(16, entry.crc32, true);
	const mark32 = (offset: number, value: number) => {
		if (value >= ZIP64_THRESHOLD) view.setUint32(offset, 0xffffffff, true);
		else view.setUint32(offset, value, true);
	};
	mark32(20, entry.compressedSize);
	mark32(24, entry.uncompressedSize);
	view.setUint16(28, entry.nameBytes.length, true);
	view.setUint16(30, extraLength, true);
	// 32..45: comment/disk/internal/external attributes — zeroed
	mark32(42, entry.localHeaderOffset);
	record.set(entry.nameBytes, 46);
	if (zip64) {
		const extraOffset = 46 + entry.nameBytes.length;
		view.setUint16(extraOffset, 0x0001, true);
		view.setUint16(extraOffset + 2, 24, true);
		view.setBigUint64(extraOffset + 4, BigInt(entry.uncompressedSize), true);
		view.setBigUint64(extraOffset + 12, BigInt(entry.compressedSize), true);
		view.setBigUint64(extraOffset + 20, BigInt(entry.localHeaderOffset), true);
	}
	return record;
}

/** EOCD, upgraded to the ZIP64 pair when the archive does not fit the
 * classic 32-bit fields. */
export function buildEndOfCentralDirectory({
	entryCount,
	centralDirectorySize,
	centralDirectoryOffset,
}: {
	entryCount: number;
	centralDirectorySize: number;
	centralDirectoryOffset: number;
}): Uint8Array {
	const zip64 =
		entryCount >= 0xffff ||
		centralDirectorySize >= ZIP64_THRESHOLD ||
		centralDirectoryOffset >= ZIP64_THRESHOLD;
	if (!zip64) {
		const end = new Uint8Array(22);
		const view = new DataView(end.buffer);
		view.setUint32(0, 0x06054b50, true);
		view.setUint16(8, entryCount, true);
		view.setUint16(10, entryCount, true);
		view.setUint32(12, centralDirectorySize, true);
		view.setUint32(16, centralDirectoryOffset, true);
		return end;
	}
	// [ZIP64 EOCD][ZIP64 EOCD locator][classic EOCD with marker values]
	const out = new Uint8Array(56 + 20 + 22);
	const view = new DataView(out.buffer);
	view.setUint32(0, 0x06064b50, true); // ZIP64 EOCD signature
	view.setBigUint64(4, BigInt(44), true); // size of ZIP64 EOCD record - 12
	view.setUint16(12, 45, true); // version made by
	view.setUint16(14, 45, true); // version needed
	view.setBigUint64(24, BigInt(entryCount), true);
	view.setBigUint64(32, BigInt(entryCount), true);
	view.setBigUint64(40, BigInt(centralDirectorySize), true);
	view.setBigUint64(48, BigInt(centralDirectoryOffset), true);
	view.setUint32(56, 0x07064b50, true); // ZIP64 EOCD locator signature
	view.setBigUint64(64, BigInt(centralDirectoryOffset), true); // EOCD64 offset
	view.setUint32(76, 0x06054b50, true); // classic EOCD signature
	view.setUint16(84, 0xffff, true); // entry count marker
	view.setUint16(86, 0xffff, true);
	view.setUint32(88, 0xffffffff, true); // central directory size marker
	view.setUint32(92, 0xffffffff, true); // central directory offset marker
	return out;
}
