import type {
	ExportOutput as HeadlessExportOutput,
	MediaSourceDescriptor,
} from "@rimecut/api/headless";
import type { ExportFormat } from "@/lib/export";
import { getExportFileExtension, getExportMimeType } from "@/lib/export";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";
import {
	registerPendingExportPickedFileHandle,
	takePendingExportPickedFileHandle,
	takeWorkerExportPickedFileHandle,
} from "./picked-export-handles";
import { writeExportBlob, type ExportSaveTarget } from "./save-target";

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
 * Unified job-scoped output target prepared before `HeadlessSession.export`
 * starts, shared identically by WebCodecs and Native export pipelines.
 */
export interface PreparedRendererExportTarget {
	readonly destination: MediaSourceDescriptor;
	commit(output: HeadlessExportOutput): Promise<StreamingExportOutput>;
	cleanupUncommitted(): Promise<void>;
}

/**
 * `WritableStream` sink for mediabunny's `StreamTarget`. Chunks arrive as
 * `{ type: "write", data, position }` writes; each one is appended to the
 * destination file immediately, so at most one in-flight chunk is resident.
 * The destination file is resolved lazily by {@link FileChunkSink.openFile},
 * so the same sink serves OPFS files and user-picked save targets.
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

function createOpfsFileDestination({
	directoryName,
	filename,
	mimeType,
}: {
	directoryName: string;
	filename: string;
	mimeType: string;
}): StreamingExportDestination {
	if (!("storage" in navigator && "getDirectory" in navigator.storage)) {
		throw new Error("Streaming export requires OPFS support");
	}
	let directoryPromise: Promise<FileSystemDirectoryHandle> | null = null;
	const getDirectory = (): Promise<FileSystemDirectoryHandle> => {
		directoryPromise ??= navigator.storage
			.getDirectory()
			.then((root) => root.getDirectoryHandle(directoryName, { create: true }));
		return directoryPromise;
	};
	const sink = new FileChunkSink(
		async () => {
			const directory = await getDirectory();
			return directory.getFileHandle(filename, { create: true });
		},
		{
			deleteFile: async () => {
				const directory = await getDirectory();
				await directory.removeEntry(filename);
			},
		},
	);
	const writable = new WritableStream<ChunkWrite>(sink);
	const output: StreamingExportOutput = {
		filename,
		mimeType,
		byteLength: () => sink.getByteLength(),
		toBlob: async () => {
			const file = await sink.getFile();
			if (!file) throw new Error("Export output file unavailable");
			return file;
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

	const filename = `${sanitizeFilename(projectName)}${getExportFileExtension({ format })}`;
	return createOpfsFileDestination({
		directoryName: EXPORT_TEMP_DIRECTORY,
		filename,
		mimeType: getExportMimeType({ format }),
	});
}

/**
 * Worker-facing destination factory for an `ExportJobRequest.destination`.
 * Streams muxed chunks directly into the target OPFS `directory/key` (or a
 * pre-picked `FileSystemFileHandle`) in a single pass without creating an
 * intermediate `OPFS/exports/...` copy.
 */
export async function createExportJobDestination({
	jobId,
	destination,
	format,
}: {
	jobId: string;
	destination: MediaSourceDescriptor;
	format: ExportFormat;
	projectName?: string;
}): Promise<StreamingExportDestination> {
	const pickedHandle = takeWorkerExportPickedFileHandle(jobId);
	const mimeType = destination.mimeType ?? getExportMimeType({ format });
	if (pickedHandle) {
		return createPickedFileDestination({
			handle: pickedHandle,
			filename:
				pickedHandle.name || `${jobId}${getExportFileExtension({ format })}`,
			mimeType,
		});
	}
	if (destination.kind !== "pool") {
		throw new Error("Web Worker export destination must use pool storage");
	}
	const separator = destination.locator.lastIndexOf("/");
	if (separator < 1 || separator === destination.locator.length - 1) {
		throw new Error("pool export locator must be directory/key");
	}
	const directoryName = destination.locator.slice(0, separator);
	const filename = destination.locator.slice(separator + 1);
	return createOpfsFileDestination({
		directoryName,
		filename,
		mimeType,
	});
}

async function pruneStaleProjectOpfsExports(
	projectId: string,
	keepKey: string,
): Promise<void> {
	if (!OPFSAdapter.isSupported()) return;
	try {
		const adapter = new OPFSAdapter(projectId);
		const entries = await adapter.list();
		await Promise.all(
			entries
				.filter(
					(key) =>
						key !== keepKey &&
						key.startsWith("export-") &&
						/\.(?:mp4|mov|m4v|webm|mkv)$/i.test(key),
				)
				.map((key) => adapter.remove(key).catch(() => undefined)),
		);
	} catch {
		// Best-effort scratch pruning must never block a new export.
	}
}

export async function prepareRendererExportTarget({
	jobId,
	projectId,
	outputKey,
	filename,
	mimeType,
	saveTarget,
}: {
	jobId: string;
	projectId: string;
	outputKey: string;
	filename: string;
	mimeType: string;
	format: ExportFormat;
	saveTarget?: ExportSaveTarget | null;
}): Promise<PreparedRendererExportTarget> {
	await pruneStaleProjectOpfsExports(projectId, outputKey);
	const pickedHandle =
		saveTarget && typeof saveTarget.handle !== "string"
			? saveTarget.handle
			: null;
	if (pickedHandle) {
		registerPendingExportPickedFileHandle(jobId, pickedHandle);
	}
	const locator = `${projectId}/${outputKey}`;
	return {
		destination: {
			mediaId: jobId,
			kind: "pool",
			locator,
			mimeType,
		},
		async commit(output) {
			takePendingExportPickedFileHandle(jobId);
			const adapter = new OPFSAdapter(projectId);
			const poolFile = await adapter.get(outputKey);
			if (!poolFile && pickedHandle) {
				const directFile = await pickedHandle.getFile().catch(() => null);
				if (!directFile || directFile.size !== output.byteLength) {
					throw new Error(
						"Export output could not be read from the committed destination",
					);
				}
				const outputSize = directFile.size;
				return {
					filename,
					mimeType: output.mimeType,
					byteLength: () => outputSize,
					toBlob: async () => pickedHandle.getFile(),
					close: async () => {},
					discard: async () => {},
				};
			}
			if (!poolFile || poolFile.size !== output.byteLength) {
				throw new Error(
					"Export output could not be read from the committed destination",
				);
			}
			if (saveTarget) {
				await writeExportBlob({ target: saveTarget, blob: poolFile });
				await adapter.remove(outputKey).catch(() => undefined);
				const outputSize = poolFile.size;
				return {
					filename,
					mimeType: output.mimeType,
					byteLength: () => outputSize,
					toBlob: async () => {
						if (pickedHandle) return pickedHandle.getFile();
						return poolFile;
					},
					close: async () => {},
					discard: async () => {},
				};
			}
			const outputSize = poolFile.size;
			let outputFile: File | null = poolFile;
			return {
				filename,
				mimeType: output.mimeType,
				byteLength: () => outputSize,
				toBlob: async () => {
					if (!outputFile) throw new Error("Export output is closed");
					return outputFile;
				},
				// Browser `<a download>` consumes the OPFS-backed File asynchronously
				// after `click()`, so immediate removal would abort the download;
				// stale `export-*` entries are pruned when the next export starts.
				close: async () => {
					outputFile = null;
				},
				discard: async () => {
					outputFile = null;
					await adapter.remove(outputKey);
				},
			};
		},
		async cleanupUncommitted() {
			takePendingExportPickedFileHandle(jobId);
			await new OPFSAdapter(projectId).remove(outputKey);
		},
	};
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
