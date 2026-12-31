import { getWorkerNativeBinaryInvoke } from "@/lib/headless/worker-native-binary";
import { invokeCommand } from "../tauri/commands";

/**
 * Bounded raw-binary export write transport shared by Tauri's main thread and
 * WebCodecs Worker (`host-export-sink`).
 *
 * Unlike `@tauri-apps/plugin-fs` `FileHandle.write` (`plugin:fs|write`), which
 * JSON-serializes `Uint8Array` payloads through `Array.from(data)` (~4x JSON
 * text bloat + V8 array length limits), `export_write_file_buffer` and
 * `android_write_export_buffer` transmit raw binary `Uint8Array` slices and
 * commit through the same Rust `AtomicFileOutput` transaction used by
 * `NativeExportDriver`.
 */
export const NATIVE_FS_WRITE_CHUNK_BYTES = 4 * 1024 * 1024;

export type ExportBinaryWriteCommand =
	| "export_write_file_buffer"
	| "android_write_export_buffer";

export interface HostExportSinkWireEnvelope {
	readonly command: ExportBinaryWriteCommand;
	readonly headers: Readonly<Record<string, string>>;
}

export function hasExportBinaryWriteBridge(): boolean {
	return (
		getWorkerNativeBinaryInvoke() !== null || typeof window !== "undefined"
	);
}

export async function invokeExportBinaryWrite(
	command: ExportBinaryWriteCommand,
	chunk: Uint8Array,
	headers: Record<string, string>,
): Promise<number> {
	const workerBinary = getWorkerNativeBinaryInvoke();
	if (workerBinary) {
		const envelope: HostExportSinkWireEnvelope = { command, headers };
		const response = await workerBinary(
			"host-export-sink",
			JSON.stringify(envelope),
			chunk,
		);
		if (response.byteLength === 0) return chunk.byteLength;
		const parsed = Number(new TextDecoder().decode(response));
		return Number.isFinite(parsed) ? parsed : chunk.byteLength;
	}
	return invokeCommand<number>(command, chunk, { headers });
}

export async function writeAtomicNativeFileChunk({
	path,
	sinkId,
	bytes,
	position,
	isFinal,
	maxChunkBytes = NATIVE_FS_WRITE_CHUNK_BYTES,
}: {
	path: string;
	sinkId: string;
	bytes: Uint8Array;
	position?: number;
	isFinal: boolean;
	maxChunkBytes?: number;
}): Promise<number> {
	const encodedPath = encodeURIComponent(path);
	const encodedSink = encodeURIComponent(sinkId);
	if (bytes.byteLength === 0) {
		return invokeExportBinaryWrite("export_write_file_buffer", bytes, {
			"x-output-path": encodedPath,
			"x-output-sink-id": encodedSink,
			...(position !== undefined
				? { "x-output-position": String(position) }
				: {}),
			"x-output-final": isFinal ? "1" : "0",
		});
	}
	let offset = 0;
	let committedOrWritten = 0;
	while (offset < bytes.byteLength) {
		const end = Math.min(offset + maxChunkBytes, bytes.byteLength);
		const slice =
			offset === 0 && end === bytes.byteLength
				? bytes
				: bytes.subarray(offset, end);
		const finalSlice = isFinal && end >= bytes.byteLength;
		committedOrWritten = await invokeExportBinaryWrite(
			"export_write_file_buffer",
			slice,
			{
				"x-output-path": encodedPath,
				"x-output-sink-id": encodedSink,
				...(position !== undefined
					? { "x-output-position": String(position + offset) }
					: {}),
				"x-output-final": finalSlice ? "1" : "0",
			},
		);
		offset = end;
	}
	return committedOrWritten;
}

export async function abortAtomicNativeFileWrite({
	path,
	sinkId,
}: {
	path: string;
	sinkId: string;
}): Promise<void> {
	await invokeExportBinaryWrite("export_write_file_buffer", new Uint8Array(0), {
		"x-output-path": encodeURIComponent(path),
		"x-output-sink-id": encodeURIComponent(sinkId),
		"x-output-abort": "1",
	});
}

export async function writeAtomicNativeFileBlob({
	path,
	sinkId,
	blob,
	maxChunkBytes = NATIVE_FS_WRITE_CHUNK_BYTES,
}: {
	path: string;
	sinkId: string;
	blob: Blob;
	maxChunkBytes?: number;
}): Promise<void> {
	const total = blob.size;
	if (total === 0) {
		await writeAtomicNativeFileChunk({
			path,
			sinkId,
			bytes: new Uint8Array(0),
			position: 0,
			isFinal: true,
			maxChunkBytes,
		});
		return;
	}
	let offset = 0;
	try {
		while (offset < total) {
			const end = Math.min(offset + maxChunkBytes, total);
			const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
			if (chunk.byteLength !== end - offset) {
				throw new Error(
					`Export blob slice truncated at ${offset}: expected ${end - offset} bytes, read ${chunk.byteLength}`,
				);
			}
			await writeAtomicNativeFileChunk({
				path,
				sinkId,
				bytes: chunk,
				position: offset,
				isFinal: end >= total,
				maxChunkBytes,
			});
			offset = end;
		}
	} catch (error) {
		await abortAtomicNativeFileWrite({ path, sinkId }).catch(() => undefined);
		throw error;
	}
}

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
