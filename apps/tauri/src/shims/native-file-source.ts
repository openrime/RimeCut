import { tempDir } from "@tauri-apps/api/path";
import { open, remove } from "@tauri-apps/plugin-fs";

/**
 * Copies a browser `File` source into a temp file for the native decoder.
 *
 * The whole file must never be resident in one ArrayBuffer: drag-dropped or
 * pasted sources can exceed the engine's maximum allocation (observed with
 * 8 GB inputs), so the copy proceeds in bounded slices through the fs
 * plugin's positioned `FileHandle`.
 */
const TEMP_FILE_CHUNK_BYTES = 16 * 1024 * 1024;

export async function writeToTemp(
	file: File,
	signal?: AbortSignal,
	checkpoint?: () => Promise<void>,
): Promise<string> {
	signal?.throwIfAborted();
	await checkpoint?.();
	signal?.throwIfAborted();
	const tmp = await tempDir();
	const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
	const path = `${tmp}rimecut_media_${crypto.randomUUID()}_${safeName}`;
	const handle = await open(path, {
		read: false,
		write: true,
		create: true,
		truncate: true,
	});
	const chunkBytes = checkpoint ? 1024 * 1024 : TEMP_FILE_CHUNK_BYTES;
	try {
		try {
			for (let offset = 0; offset < file.size; offset += chunkBytes) {
				if (offset > 0) await checkpoint?.();
				signal?.throwIfAborted();
				const end = Math.min(offset + chunkBytes, file.size);
				const chunk = new Uint8Array(
					await file.slice(offset, end).arrayBuffer(),
				);
				signal?.throwIfAborted();
				await handle.write(chunk);
			}
			signal?.throwIfAborted();
		} finally {
			await handle.close();
		}
	} catch (error) {
		try {
			await remove(path);
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"Native media staging and cleanup failed",
			);
		}
		throw error;
	}
	return path;
}
