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
import {
	createStreamingExportDestination as createWebDestination,
	downloadStreamingExport as downloadWebStreamingExport,
	sanitizeFilename,
} from "../../../web/src/lib/export/streaming-output";
import { saveExportDialog } from "../tauri/file-dialog";
import { invokeCommand } from "../tauri/commands";
import {
	NATIVE_FS_WRITE_CHUNK_BYTES,
	writeNativeFileBytes,
} from "./native-fs-write";
import { pickExportSaveTarget, writeExportBlob } from "./native-save-target";

declare const __TAURI_PLATFORM__: string;
const PLATFORM =
	typeof __TAURI_PLATFORM__ === "string" ? __TAURI_PLATFORM__ : "";
const IS_MACOS = PLATFORM === "macos" || PLATFORM === "darwin";
const IS_IOS = PLATFORM === "ios";
const IS_ANDROID = PLATFORM === "android";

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

class ContentUriChunkSink implements UnderlyingSink<ChunkWrite> {
	private bytesWritten = 0;
	private started = false;
	private closed = false;

	constructor(private readonly uri: string) {}

	async start(): Promise<void> {}

	async write(chunk: ChunkWrite): Promise<void> {
		if (this.closed) throw new Error("ContentUriChunkSink is closed");
		this.started = true;
		let offset = 0;
		const total = chunk.data.byteLength;
		if (total === 0) return;
		while (offset < total) {
			const end = Math.min(offset + NATIVE_FS_WRITE_CHUNK_BYTES, total);
			const slice = chunk.data.subarray(offset, end);
			await invokeCommand<number>("android_write_export_buffer", slice, {
				headers: {
					"x-output-uri": this.uri,
					"x-output-position": String(chunk.position + offset),
					"x-output-final": "0",
				},
			});
			offset = end;
		}
		this.bytesWritten = Math.max(
			this.bytesWritten,
			chunk.position + chunk.data.byteLength,
		);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (!this.started) return;
		await invokeCommand<number>(
			"android_write_export_buffer",
			new Uint8Array(0),
			{
				headers: {
					"x-output-uri": this.uri,
					"x-output-final": "1",
				},
			},
		);
	}

	async abort(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (!this.started) return;
		await invokeCommand<number>(
			"android_write_export_buffer",
			new Uint8Array(0),
			{
				headers: {
					"x-output-uri": this.uri,
					"x-output-abort": "1",
				},
			},
		).catch(() => undefined);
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
		if (handle.startsWith("content://")) {
			const sink = new ContentUriChunkSink(handle);
			const writable = new WritableStream<ChunkWrite>(sink);
			const output: StreamingExportOutput = {
				filename: saveTarget.filename,
				mimeType: getExportMimeType({ format }),
				byteLength: () => sink.getByteLength(),
				toBlob: async () => {
					throw new Error(
						"Streamed Android content URI destination cannot be re-read as a Blob",
					);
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

function isWebDownloadProbeActive(): boolean {
	return (
		typeof window !== "undefined" &&
		"__rimecutOriginalCreateObjectURL" in window
	);
}

/**
 * Delivers an export when no saveTarget was pre-selected.
 *
 * WKWebView (macOS/iOS) and Android WebView do not download `blob:` `<a download>`
 * anchors without a native download delegate:
 * - On iOS, video outputs stage to tempDir and save directly to Photos via
 *   `export_save_to_photos`.
 * - On macOS and Android (and iOS non-video), prompt the host save picker
 *   (`saveExportDialog` / `android_pick_export`) and stream the OPFS File.
 * - E2E probes hooking `URL.createObjectURL` and Windows/Linux WebViews retain
 *   the standard anchor download flow.
 */
export async function downloadStreamingExport(
	output: StreamingExportOutput,
): Promise<void> {
	if (isWebDownloadProbeActive() || (!IS_MACOS && !IS_IOS && !IS_ANDROID)) {
		await downloadWebStreamingExport(output);
		return;
	}
	const dot = output.filename.lastIndexOf(".");
	const extension = dot >= 0 ? output.filename.slice(dot) : ".mp4";
	if (
		IS_IOS &&
		(output.mimeType.startsWith("video/") ||
			/\.(?:mp4|mov|m4v)$/i.test(extension))
	) {
		const tempPath = await saveExportDialog(output.filename);
		if (!tempPath) return;
		const blob = await output.toBlob();
		await writeExportBlob({
			target: { filename: output.filename, handle: tempPath },
			blob,
		});
		return;
	}
	const target = await pickExportSaveTarget({
		suggestedName: output.filename,
		extension,
		mimeType: output.mimeType,
	});
	if (!target) return;
	const blob = await output.toBlob();
	await writeExportBlob({ target, blob });
}

export { sanitizeFilename };
export { FileChunkSink } from "../../../web/src/lib/export/streaming-output";
export type {
	ChunkWrite,
	StreamingExportDestination,
	StreamingExportOutput,
} from "../../../web/src/lib/export/streaming-output";
