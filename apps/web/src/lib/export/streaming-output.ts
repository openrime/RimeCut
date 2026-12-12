import type { ExportFormat } from "@/lib/export";
import { getExportFileExtension, getExportMimeType } from "@/lib/export";
import type { ExportSaveTarget } from "./save-target";

/**
 * Streamed export output. Muxed bytes are persisted to the destination in
 * chunks as they are produced; no buffer proportional to the full output is
 * ever held in memory.
 */
export interface StreamingExportOutput {
	/** File name (without directory) the user should receive. */
	readonly filename: string;
	readonly mimeType: string;
	/** Number of bytes written so far. */
	byteLength(): number;
	/** Materializes the finished output for download (file-backed Blob on OPFS). */
	toBlob(): Promise<Blob>;
	/** Commits the written file and releases destination resources. */
	close(): Promise<void>;
	/** Deletes the destination file; for failed or cancelled exports. */
	discard(): Promise<void>;
}

export interface ChunkWrite {
	readonly type: "write";
	readonly data: Uint8Array;
	readonly position: number;
}

/** A destination pair created by {@link createStreamingExportDestination}. */
export interface StreamingExportDestination {
	readonly output: StreamingExportOutput;
	readonly writable: WritableStream<ChunkWrite>;
}

/**
 * `WritableStream` sink for mediabunny's `StreamTarget`. Chunks arrive as
 * `{ type: "write", data, position }` writes; each one is appended to the
 * destination file immediately, so at most one in-flight chunk is resident.
 * The destination file is resolved lazily by {@link FileChunkSink.openFile},
 * so the same sink serves OPFS scratch files and user-picked save targets.
 */
export class FileChunkSink implements UnderlyingSink<ChunkWrite> {
	private handle: FileSystemFileHandle | null = null;
	private writable: FileSystemWritableFileStream | null = null;
	private bytesWritten = 0;
	private closed = false;

	constructor(
		private readonly openFile: () => Promise<FileSystemFileHandle>,
		private readonly cleanup: {
			/** Deletes the destination file; keeps failed exports atomic. */
			deleteFile?: () => Promise<void>;
			/**
			 * Whether aborting the underlying writable discards buffered
			 * writes. True for user-picked files, where the swap-based
			 * `FileSystemWritableFileStream` reverts the file on abort.
			 */
			discardWritesOnAbort?: boolean;
		} = {},
	) {}

	async start(): Promise<void> {
		this.handle = await this.openFile();
		this.writable = await this.handle.createWritable();
	}

	async write(chunk: ChunkWrite): Promise<void> {
		if (this.closed) throw new Error("FileChunkSink is closed");
		if (!this.writable) throw new Error("FileChunkSink not started");

		// mediabunny seeks back to patch mp4 headers once final sizes are
		// known; `{ type: "write", position }` is an absolute-offset write.
		await this.writable.write({
			type: "write",
			data: chunk.data,
			position: chunk.position,
		} as FileSystemWriteChunkType);
		this.bytesWritten = Math.max(
			this.bytesWritten,
			chunk.position + chunk.data.byteLength,
		);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		try {
			await this.writable?.close();
		} finally {
			this.writable = null;
		}
	}

	/**
	 * Called by the streams machinery on error/abort. OPFS write streams close
	 * themselves on abort; deleting the partial file keeps exports atomic.
	 */
	async abort(): Promise<void> {
		this.closed = true;
		const writable = this.writable;
		this.writable = null;
		if (this.cleanup.discardWritesOnAbort) {
			await writable?.abort().catch(() => undefined);
		}
		await this.cleanup.deleteFile?.().catch(() => undefined);
	}

	getByteLength(): number {
		return this.bytesWritten;
	}

	async getFile(): Promise<File | null> {
		return this.handle ? this.handle.getFile() : null;
	}
}

const EXPORT_TEMP_DIRECTORY = "exports";

export async function createStreamingExportDestination({
	format,
	projectName,
	saveTarget,
}: {
	format: ExportFormat;
	projectName: string;
	/** Pre-picked user destination; `null` keeps the OPFS + download flow. */
	saveTarget?: ExportSaveTarget | null;
}): Promise<StreamingExportDestination> {
	if (saveTarget) {
		const handle = saveTarget.handle;
		if (typeof handle === "string") {
			// Path-string targets exist only when a host save dialog produced
			// them; the Web baseline always receives a FileSystemFileHandle.
			throw new Error("Path save targets require host support");
		}
		return createPickedFileDestination({
			handle,
			filename: saveTarget.filename,
			mimeType: getExportMimeType({ format }),
		});
	}

	if (!("storage" in navigator && "getDirectory" in navigator.storage)) {
		throw new Error("Streaming export requires OPFS support");
	}

	const root = await navigator.storage.getDirectory();
	const directory = await root.getDirectoryHandle(EXPORT_TEMP_DIRECTORY, {
		create: true,
	});
	const filename = `${sanitizeFilename(projectName)}${getExportFileExtension({ format })}`;

	const sink = new FileChunkSink(
		() => directory.getFileHandle(filename, { create: true }),
		{ deleteFile: () => directory.removeEntry(filename) },
	);
	const writable = new WritableStream<ChunkWrite>(sink);

	const output: StreamingExportOutput = {
		filename,
		mimeType: getExportMimeType({ format }),
		byteLength: () => sink.getByteLength(),
		toBlob: async () => {
			const file = await sink.getFile();
			if (!file) throw new Error("Export output file unavailable");
			return file;
		},
		close: async () => {
			// Commit the written file; failed/cancelled exports call
			// discard() instead.
			await sink.close();
		},
		discard: async () => {
			await sink.abort();
		},
	};

	return { output, writable };
}

/**
 * Destination that streams directly into the file the user picked through
 * `showSaveFilePicker`; no OPFS scratch copy and no download step afterwards.
 */
function createPickedFileDestination({
	handle,
	filename,
	mimeType,
}: {
	handle: FileSystemFileHandle;
	filename: string;
	mimeType: string;
}): StreamingExportDestination {
	const sink = new FileChunkSink(() => Promise.resolve(handle), {
		discardWritesOnAbort: true,
	});
	const writable = new WritableStream<ChunkWrite>(sink);

	const output: StreamingExportOutput = {
		filename,
		mimeType,
		byteLength: () => sink.getByteLength(),
		toBlob: async () => handle.getFile(),
		close: async () => {
			await sink.close();
		},
		discard: async () => {
			await sink.abort();
		},
	};

	return { output, writable };
}

/** Downloads the finished file without buffering it in the JS heap. */
export async function downloadStreamingExport(
	output: StreamingExportOutput,
): Promise<void> {
	const blob = await output.toBlob();
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = output.filename;
	document.body.appendChild(anchor);
	anchor.click();
	document.body.removeChild(anchor);
	URL.revokeObjectURL(url);
}

const INVALID_FILENAME_CHARS = /[\\/:*?"<>|]/;

export function sanitizeFilename(name: string): string {
	const cleaned = [...name]
		.map((char) =>
			char < " " || INVALID_FILENAME_CHARS.test(char) ? "_" : char,
		)
		.join("")
		.trim();
	return cleaned || "export";
}
