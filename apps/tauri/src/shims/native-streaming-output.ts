import { remove } from "@tauri-apps/plugin-fs";
import type {
	ExportOutput as HeadlessExportOutput,
	MediaSourceDescriptor,
} from "@rimecut/api/headless";
import type { ExportFormat } from "@/lib/export";
import { getExportFileExtension, getExportMimeType } from "@/lib/export";
import type { ExportSaveTarget } from "@/lib/export/save-target";
import type {
	ChunkWrite,
	PreparedRendererExportTarget,
	StreamingExportDestination,
	StreamingExportOutput,
} from "@/lib/export/streaming-output";
import {
	createExportJobDestination as createWebExportJobDestination,
	createStreamingExportDestination as createWebDestination,
	downloadStreamingExport as downloadWebStreamingExport,
	sanitizeFilename,
} from "../../../web/src/lib/export/streaming-output";
import { saveExportDialog } from "../tauri/file-dialog";
import { invokeCommand } from "../tauri/commands";
import { invokeNative } from "../tauri/native-plugin";
import {
	NATIVE_FS_WRITE_CHUNK_BYTES,
	abortAtomicNativeFileWrite,
	hasExportBinaryWriteBridge,
	invokeExportBinaryWrite,
	writeAtomicNativeFileChunk,
} from "./native-fs-write";
import {
	basename,
	isVideoOutput,
	pickExportSaveTarget,
	writeExportBlob,
} from "./native-save-target";

declare const __TAURI_PLATFORM__: string;
const PLATFORM =
	typeof __TAURI_PLATFORM__ === "string" ? __TAURI_PLATFORM__ : "";
const IS_MACOS = PLATFORM === "macos" || PLATFORM === "darwin";
const IS_IOS = PLATFORM === "ios";
const IS_ANDROID = PLATFORM === "android";

const MEDIA_READ_CHUNK_BYTES = 16 * 1024 * 1024;
const STAGED_EXPORT_PATH = Symbol("rimecut.stagedExportPath");

interface DeliveredExportOutput {
	readonly destination: string;
	readonly byteLength: number;
}

interface StagedStreamingExportOutput extends StreamingExportOutput {
	[STAGED_EXPORT_PATH]?: string;
}

/**
 * Tauri unified streaming and job output destination shared identically by
 * WebCodecs and Native export pipelines.
 *
 * - Both WebCodecs (`PathChunkSink` -> raw binary `export_write_file_buffer`)
 *   and Native (`NativeExportDriver` -> `AtomicFileOutput`) write to a sibling
 *   temporary file in the target directory and atomically `rename` on finalize,
 *   preserving pre-existing destination files on failure or cancellation without
 *   any OPFS round-trip or JSON `Array.from(data)` serialization.
 * - Default (`saveTarget === null`) exports stage directly to `<stage_root>/deliver`
 *   on the native filesystem and commit via `headless_deliver_staged_export`
 *   (`O(1)` same-volume `std::fs::rename` or kernel cross-volume copy).
 */
class PathChunkSink implements UnderlyingSink<ChunkWrite> {
	private bytesWritten = 0;
	private started = false;
	private closed = false;
	private readonly sinkId: string;

	constructor(
		private readonly path: string,
		sinkId?: string,
	) {
		this.sinkId = sinkId ?? `sink-${crypto.randomUUID()}`;
	}

	async start(): Promise<void> {
		// Opened lazily on first write so unused destinations never touch disk.
	}

	async write(chunk: ChunkWrite): Promise<void> {
		if (this.closed) throw new Error("PathChunkSink is closed");
		if (chunk.data.byteLength === 0) return;
		this.started = true;
		await writeAtomicNativeFileChunk({
			path: this.path,
			sinkId: this.sinkId,
			bytes: chunk.data,
			position: chunk.position,
			isFinal: false,
		});
		this.bytesWritten = Math.max(
			this.bytesWritten,
			chunk.position + chunk.data.byteLength,
		);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (!this.started) return;
		const committed = await writeAtomicNativeFileChunk({
			path: this.path,
			sinkId: this.sinkId,
			bytes: new Uint8Array(0),
			isFinal: true,
		});
		if (Number.isFinite(committed) && committed > 0) {
			this.bytesWritten = committed;
		}
	}

	async abort(): Promise<void> {
		this.closed = true;
		if (!this.started) return;
		await abortAtomicNativeFileWrite({
			path: this.path,
			sinkId: this.sinkId,
		}).catch(() => undefined);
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
			await invokeExportBinaryWrite("android_write_export_buffer", slice, {
				"x-output-uri": this.uri,
				"x-output-position": String(chunk.position + offset),
				"x-output-final": "0",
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
		await invokeExportBinaryWrite(
			"android_write_export_buffer",
			new Uint8Array(0),
			{
				"x-output-uri": this.uri,
				"x-output-final": "1",
			},
		);
	}

	async abort(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (!this.started) return;
		await invokeExportBinaryWrite(
			"android_write_export_buffer",
			new Uint8Array(0),
			{
				"x-output-uri": this.uri,
				"x-output-abort": "1",
			},
		).catch(() => undefined);
	}

	getByteLength(): number {
		return this.bytesWritten;
	}
}

async function readNativePathToFile({
	path,
	filename,
	mimeType,
	expectedByteLength,
}: {
	path: string;
	filename: string;
	mimeType: string;
	expectedByteLength?: number;
}): Promise<File> {
	const total = await invokeCommand<number>("media_source_size", { path });
	if (
		expectedByteLength !== undefined &&
		expectedByteLength > 0 &&
		total !== expectedByteLength
	) {
		throw new Error(
			`Export output size mismatch at ${path}: expected ${expectedByteLength}, found ${total}`,
		);
	}
	const parts: BlobPart[] = [];
	let offset = 0;
	while (offset < total) {
		const end = Math.min(offset + MEDIA_READ_CHUNK_BYTES, total);
		const raw = await invokeCommand<ArrayBuffer | Uint8Array | number[]>(
			"media_read_range",
			{
				path,
				start: offset,
				end,
			},
		);
		const chunk =
			raw instanceof Uint8Array
				? raw
				: raw instanceof ArrayBuffer
					? new Uint8Array(raw)
					: Uint8Array.from(raw);
		if (chunk.byteLength !== end - offset) {
			throw new Error(
				`Export output range read truncated at ${offset}: expected ${end - offset}, received ${chunk.byteLength}`,
			);
		}
		parts.push(chunk as Uint8Array<ArrayBuffer>);
		offset = end;
	}
	return new File(parts, filename, { type: mimeType });
}

function createPathStreamingDestination({
	path,
	filename,
	mimeType,
	sinkId,
}: {
	path: string;
	filename: string;
	mimeType: string;
	sinkId?: string;
}): StreamingExportDestination {
	const sink = new PathChunkSink(path, sinkId);
	const writable = new WritableStream<ChunkWrite>(sink);
	const output: StreamingExportOutput = {
		filename,
		mimeType,
		byteLength: () => sink.getByteLength(),
		toBlob: () =>
			readNativePathToFile({
				path,
				filename,
				mimeType,
			}),
		close: async () => {
			await sink.close();
		},
		discard: async () => {
			await sink.abort();
		},
	};
	return { output, writable };
}

function createContentUriStreamingDestination({
	uri,
	filename,
	mimeType,
}: {
	uri: string;
	filename: string;
	mimeType: string;
}): StreamingExportDestination {
	const sink = new ContentUriChunkSink(uri);
	const writable = new WritableStream<ChunkWrite>(sink);
	const output: StreamingExportOutput = {
		filename,
		mimeType,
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
		const mimeType = getExportMimeType({ format });
		if (handle.startsWith("content://")) {
			return createContentUriStreamingDestination({
				uri: handle,
				filename: saveTarget.filename,
				mimeType,
			});
		}
		return createPathStreamingDestination({
			path: handle,
			filename: saveTarget.filename,
			mimeType,
		});
	}

	return createWebDestination({ format, projectName, saveTarget });
}

export async function createExportJobDestination({
	jobId,
	destination,
	format,
	projectName,
}: {
	jobId: string;
	destination: MediaSourceDescriptor;
	format: ExportFormat;
	projectName?: string;
}): Promise<StreamingExportDestination> {
	const mimeType = destination.mimeType ?? getExportMimeType({ format });
	if (
		(destination.kind === "native-path" ||
			destination.kind === "app-container-path") &&
		hasExportBinaryWriteBridge()
	) {
		const locator = destination.locator.trim();
		if (!locator) {
			throw new Error("Native export destination locator is empty");
		}
		return createPathStreamingDestination({
			path: locator,
			filename: basename(locator),
			mimeType,
			sinkId: jobId,
		});
	}
	if (destination.kind === "content-uri" && hasExportBinaryWriteBridge()) {
		const locator = destination.locator.trim();
		if (!locator) {
			throw new Error("Content URI export destination locator is empty");
		}
		return createContentUriStreamingDestination({
			uri: locator,
			filename: `${jobId}${getExportFileExtension({ format })}`,
			mimeType,
		});
	}
	return createWebExportJobDestination({
		jobId,
		destination,
		format,
		projectName,
	});
}

async function discardStagedPath(stagePath: string): Promise<void> {
	await invokeCommand<void>("headless_discard_staged_export", {
		stagePath,
	}).catch(() => undefined);
}

export async function prepareRendererExportTarget({
	jobId,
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
	if (saveTarget && typeof saveTarget.handle === "string") {
		const targetHandle = saveTarget.handle;
		const isContentUri = targetHandle.startsWith("content://");
		return {
			destination: {
				mediaId: jobId,
				kind: isContentUri ? "content-uri" : "native-path",
				locator: targetHandle,
				mimeType,
			},
			async commit(output: HeadlessExportOutput) {
				if (
					!isContentUri &&
					IS_IOS &&
					isVideoOutput(targetHandle, output.mimeType) &&
					(typeof document === "undefined" ||
						document.body?.dataset?.testSuppressDownload !== "true")
				) {
					try {
						await invokeNative("native-codec", "export_save_to_photos", {
							path: targetHandle,
						});
					} finally {
						await remove(targetHandle).catch(() => undefined);
					}
				}
				const committedBytes = output.byteLength;
				return {
					filename,
					mimeType: output.mimeType,
					byteLength: () => committedBytes,
					toBlob: () => {
						if (isContentUri) {
							return Promise.reject(
								new Error(
									"Committed Android content URI export cannot be re-read as a Blob",
								),
							);
						}
						return readNativePathToFile({
							path: targetHandle,
							filename,
							mimeType: output.mimeType,
							expectedByteLength: committedBytes,
						});
					},
					close: async () => {},
					discard: async () => {
						if (!isContentUri) {
							await remove(targetHandle).catch(() => undefined);
						}
					},
				};
			},
			async cleanupUncommitted() {
				// AtomicFileOutput in Rust already cleans up its sibling `.tmp` file
				// without touching any pre-existing user file at `targetHandle`.
			},
		};
	}

	const dot = outputKey.lastIndexOf(".");
	const extension = dot >= 0 ? outputKey.slice(dot + 1) : "mp4";
	const stagePath = await invokeCommand<string>(
		"headless_prepare_export_stage_path",
		{
			jobId,
			extension,
		},
	);
	let released = false;
	const releaseOnce = async (): Promise<void> => {
		if (released) return;
		released = true;
		await discardStagedPath(stagePath);
	};

	return {
		destination: {
			mediaId: jobId,
			kind: "app-container-path",
			locator: stagePath,
			mimeType,
		},
		async commit(output: HeadlessExportOutput) {
			const observedBytes = await invokeCommand<number>("media_source_size", {
				path: stagePath,
			});
			if (observedBytes !== output.byteLength || observedBytes <= 0) {
				await releaseOnce();
				throw new Error(
					"Export output could not be read from the committed destination",
				);
			}
			const stagedOutput: StagedStreamingExportOutput = {
				filename,
				mimeType: output.mimeType,
				byteLength: () => observedBytes,
				toBlob: async () => {
					if (released) throw new Error("Export output is closed");
					return readNativePathToFile({
						path: stagePath,
						filename,
						mimeType: output.mimeType,
						expectedByteLength: observedBytes,
					});
				},
				close: async () => {
					await releaseOnce();
				},
				discard: async () => {
					await releaseOnce();
				},
			};
			Object.defineProperty(stagedOutput, STAGED_EXPORT_PATH, {
				value: stagePath,
				configurable: true,
			});
			return stagedOutput;
		},
		async cleanupUncommitted() {
			await releaseOnce();
		},
	};
}

function getStagedExportPath(output: StreamingExportOutput): string | null {
	const value = (output as StagedStreamingExportOutput)[STAGED_EXPORT_PATH];
	return typeof value === "string" && value.length > 0 ? value : null;
}

function clearStagedExportPath(output: StreamingExportOutput): void {
	delete (output as StagedStreamingExportOutput)[STAGED_EXPORT_PATH];
}

function isWebDownloadProbeActive(): boolean {
	return (
		typeof window !== "undefined" &&
		"__rimecutOriginalCreateObjectURL" in window
	);
}

/**
 * Delivers an export when no `saveTarget` was pre-selected.
 *
 * - E2E probes hooking `URL.createObjectURL` receive a real `Blob` via
 *   `downloadWebStreamingExport`.
 * - Staged native/WebCodecs exports commit directly in Rust via
 *   `headless_deliver_staged_export` (`O(1)` same-volume `std::fs::rename` or
 *   kernel cross-volume copy — zero OPFS and zero JS heap buffering):
 *   - Windows/Linux: moves directly into the OS `Downloads` directory under a
 *     collision-free filename (`name.mp4`, `name (1).mp4`, ...).
 *   - macOS/Android: prompts `pickExportSaveTarget` and commits directly to the
 *     chosen path or Android SAF `content://` URI.
 *   - iOS: saves video outputs directly to Photos via `export_save_to_photos`.
 */
export async function downloadStreamingExport(
	output: StreamingExportOutput,
): Promise<void> {
	if (isWebDownloadProbeActive()) {
		await downloadWebStreamingExport(output);
		return;
	}
	const stagePath = getStagedExportPath(output);
	const dot = output.filename.lastIndexOf(".");
	const extension = dot >= 0 ? output.filename.slice(dot) : ".mp4";

	if (stagePath) {
		if (!IS_MACOS && !IS_IOS && !IS_ANDROID) {
			await invokeCommand<DeliveredExportOutput>(
				"headless_deliver_staged_export",
				{
					stagePath,
					mode: "downloads",
					suggestedFilename: output.filename,
				},
			);
			clearStagedExportPath(output);
			return;
		}
		if (IS_IOS && isVideoOutput(output.filename, output.mimeType)) {
			try {
				await invokeCommand<DeliveredExportOutput>(
					"headless_deliver_staged_export",
					{
						stagePath,
						mode: "ios-photos",
					},
				);
				clearStagedExportPath(output);
				return;
			} catch {
				// Fall through to path delivery on public-only builds without native-codec.
				const tempPath = await saveExportDialog(output.filename);
				if (!tempPath) return;
				await invokeCommand<DeliveredExportOutput>(
					"headless_deliver_staged_export",
					{
						stagePath,
						mode: "path",
						destination: tempPath,
					},
				);
				clearStagedExportPath(output);
				return;
			}
		}
		const target = await pickExportSaveTarget({
			suggestedName: output.filename,
			extension,
			mimeType: output.mimeType,
		});
		if (!target || typeof target.handle !== "string") return;
		await invokeCommand<DeliveredExportOutput>(
			"headless_deliver_staged_export",
			{
				stagePath,
				mode: target.handle.startsWith("content://") ? "content-uri" : "path",
				destination: target.handle,
			},
		);
		clearStagedExportPath(output);
		return;
	}

	if (!IS_MACOS && !IS_IOS && !IS_ANDROID) {
		await downloadWebStreamingExport(output);
		return;
	}
	if (IS_IOS && isVideoOutput(output.filename, output.mimeType)) {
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
	PreparedRendererExportTarget,
	StreamingExportDestination,
	StreamingExportOutput,
} from "../../../web/src/lib/export/streaming-output";
