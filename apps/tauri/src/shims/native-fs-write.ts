/**
 * Bounded write helpers for `@tauri-apps/plugin-fs` `FileHandle.write`.
 *
 * `FileHandle.write(data)` invokes `plugin:fs|write` with `{ rid, data }`.
 * Because `{ rid, data }` is serialized as a JSON command payload rather than a
 * raw binary body, Tauri's IPC serializer converts `Uint8Array` values through
 * `Array.from(data)`, which throws `RangeError: Invalid array length` in
 * Chromium/V8 once a single write exceeds V8's maximum JS `Array` backing store
 * (~112–128 MiB). In addition, `tauri-plugin-fs` delegates to
 * `std::io::Write::write` (not `write_all`), so any call may return a partial
 * byte count.
 *
 * Splitting every write into bounded 4 MiB slices and draining partial writes
 * keeps transient IPC heap usage small and supports multi-gigabyte exports.
 */
export const NATIVE_FS_WRITE_CHUNK_BYTES = 4 * 1024 * 1024;

export interface WritableNativeFile {
	write(data: Uint8Array): Promise<number>;
}

export async function writeNativeFileBytes(
	file: WritableNativeFile,
	bytes: Uint8Array,
	maxChunkBytes = NATIVE_FS_WRITE_CHUNK_BYTES,
): Promise<void> {
	let chunkStart = 0;
	while (chunkStart < bytes.byteLength) {
		const chunkEnd = Math.min(chunkStart + maxChunkBytes, bytes.byteLength);
		const slice =
			chunkStart === 0 && chunkEnd === bytes.byteLength
				? bytes
				: bytes.subarray(chunkStart, chunkEnd);
		let sliceOffset = 0;
		while (sliceOffset < slice.byteLength) {
			const remaining = sliceOffset === 0 ? slice : slice.subarray(sliceOffset);
			const written = await file.write(remaining);
			if (!Number.isInteger(written) || written <= 0) {
				throw new Error("Export file write made no progress");
			}
			if (written > remaining.byteLength) {
				throw new Error("Export file write exceeded requested slice length");
			}
			sliceOffset += written;
		}
		chunkStart = chunkEnd;
	}
}

export async function writeNativeFileBlob(
	file: WritableNativeFile,
	blob: Blob,
	maxChunkBytes = NATIVE_FS_WRITE_CHUNK_BYTES,
): Promise<void> {
	let offset = 0;
	while (offset < blob.size) {
		const end = Math.min(offset + maxChunkBytes, blob.size);
		const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
		if (chunk.byteLength !== end - offset) {
			throw new Error(
				`Export blob slice truncated at ${offset}: expected ${end - offset} bytes, read ${chunk.byteLength}`,
			);
		}
		await writeNativeFileBytes(file, chunk, maxChunkBytes);
		offset = end;
	}
}
