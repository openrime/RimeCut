import { open, readFile, remove } from "@tauri-apps/plugin-fs";
import { SeekMode } from "@tauri-apps/plugin-fs";
import type { ExportFormat } from "@/lib/export";
import { getExportMimeType } from "@/lib/export";
import type { ExportSaveTarget } from "@/lib/export/save-target";
import type {
	ChunkWrite,
	StreamingExportDestination,
	StreamingExportOutput,
} from "@/lib/export/streaming-output";
import { createStreamingExportDestination as createWebDestination } from "../../../web/src/lib/export/streaming-output";
import { writeNativeFileBytes } from "./native-fs-write";

/**
 * Tauri override of the Web streaming destination.
 *
 * Path-string save targets (produced by the host save dialog) are streamed
 * through the fs plugin with positioned writes, so the WebCodecs export
 * backend writes the muxed bytes straight into the user's file without an
 * OPFS scratch copy or download step. Everything else — OPFS scratch files,
 * FileSystemFileHandle targets — stays on the public Web implementation.
 */

type NativeFileHandle = Awaited<ReturnType<typeof open>>;

class PathChunkSink implements UnderlyingSink<ChunkWrite> {
	private file: NativeFileHandle | null = null;
	private position = 0;
	private bytesWritten = 0;
	private closed = false;

	constructor(private readonly path: string) {}

	async start(): Promise<void> {
		// Opened lazily on first write: with the native codec backend the
		// export pipeline owns the file, and truncating it here would race
		// the native writer on the same path.
	}

	private async ensureOpen(): Promise<NativeFileHandle> {
		if (!this.file) {
			this.file = await open(this.path, {
				read: false,
				write: true,
				create: true,
				truncate: true,
			});
			this.position = 0;
		}
		return this.file;
	}

	async write(chunk: ChunkWrite): Promise<void> {
		if (this.closed) throw new Error("PathChunkSink is closed");
		const file = await this.ensureOpen();

		// mediabunny seeks back to patch mp4 headers once final sizes are
		// known; position is an absolute-offset write.
		if (chunk.position !== this.position) {
			await file.seek(chunk.position, SeekMode.Start);
		}
		try {
			await writeNativeFileBytes(file, chunk.data);
		} catch (error) {
			this.position = -1;
			throw error;
		}
		this.position = chunk.position + chunk.data.byteLength;
		this.bytesWritten = Math.max(this.bytesWritten, this.position);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		try {
			await this.file?.close();
		} finally {
			this.file = null;
		}
	}

	/**
	 * Called by the streams machinery on error/abort. Removes the partial
	 * destination file; keeps failed exports atomic. Also cleans up partial
	 * output the native pipeline may have left at this path.
	 */
	async abort(): Promise<void> {
		this.closed = true;
		const file = this.file;
		this.file = null;
		await file?.close().catch(() => undefined);
		await remove(this.path).catch(() => undefined);
	}

	getByteLength(): number {
		return this.bytesWritten;
	}
}

export async function createStreamingExportDestination({
	format,
	projectName,
	saveTarget,
}: {
	format: ExportFormat;
	projectName: string;
	saveTarget?: ExportSaveTarget | null;
}): Promise<StreamingExportDestination> {
	const handle = saveTarget?.handle;
	if (saveTarget && typeof handle === "string") {
		const sink = new PathChunkSink(handle);
		const writable = new WritableStream<ChunkWrite>(sink);
		const output: StreamingExportOutput = {
			filename: saveTarget.filename,
			mimeType: getExportMimeType({ format }),
			byteLength: () => sink.getByteLength(),
			toBlob: async () => {
				const bytes = await readFile(handle);
				return new File([bytes], saveTarget.filename, {
					type: getExportMimeType({ format }),
				});
			},
			close: async () => {
				await sink.close();
			},
			discard: async () => {
				await sink.abort();
			},
		};
		return { output, writable };
	}

	return createWebDestination({ format, projectName, saveTarget });
}

export {
	downloadStreamingExport,
	sanitizeFilename,
} from "../../../web/src/lib/export/streaming-output";
export { FileChunkSink } from "../../../web/src/lib/export/streaming-output";
export type {
	ChunkWrite,
	StreamingExportDestination,
	StreamingExportOutput,
} from "../../../web/src/lib/export/streaming-output";
