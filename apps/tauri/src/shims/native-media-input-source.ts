import { convertFileSrc } from "@tauri-apps/api/core";
import type { MediaSource } from "@rimecut/api";
import { BlobSource, type Source, CustomSource, UrlSource } from "mediabunny";
import { remove } from "@tauri-apps/plugin-fs";
import { writeToTemp } from "./native-file-source";
import { isRecordingSource } from "./recording-source";
import { invokeCommand as invokeHostCommand } from "../tauri/commands";
import {
	preparePathTelemetry,
	stashPreparedSourceTelemetry,
	telemetrySourcePath,
} from "./native-telemetry";

let workerInvoke:
	| (<T>(command: string, payload?: Record<string, unknown>) => Promise<T>)
	| null = null;

function invokeCommand<T>(
	command: string,
	payload?: Record<string, unknown>,
): Promise<T> {
	return workerInvoke
		? workerInvoke<T>(command, payload)
		: invokeHostCommand<T>(command, payload);
}

export interface MediaInputSourceAdapter {
	create(source: MediaSource): Source;
	readBlob(source: MediaSource): Promise<Blob>;
	createDisplayUrl(source: MediaSource): string;
	isSourceAvailable?(source: MediaSource): Promise<boolean>;
	prepareWorkerSource?(path: string): Promise<string>;
	prepareTelemetry?(source: MediaSource, requiredBrand?: string): Promise<void>;
	prepareNativeSource?(
		file: File,
		signal: AbortSignal,
		checkpoint: () => Promise<void>,
	): Promise<{ source: MediaSource; release(): Promise<void> }>;
	setWorkerInvoke?(invoke: typeof workerInvoke): void;
	getSize(source: MediaSource): Promise<number>;
	readRange(
		source: MediaSource,
		start: number,
		end: number,
	): Promise<Uint8Array>;
	readRanges?(
		source: Extract<
			MediaSource,
			{ kind: "native-path" | "app-container-path" }
		>,
		ranges: readonly { start: number; end: number }[],
	): Promise<Uint8Array>;
}

export const mediaInputSourceAdapter: MediaInputSourceAdapter = {
	async prepareTelemetry(source, requiredBrand) {
		const path = telemetrySourcePath(source);
		if (!path)
			throw new Error("Native telemetry preparation requires a local source");
		const prepared = await preparePathTelemetry(
			path,
			requiredBrand,
			invokeCommand,
		);
		stashPreparedSourceTelemetry(source, path, prepared);
	},
	setWorkerInvoke(invoke) {
		workerInvoke = invoke;
	},
	create(source) {
		switch (source.kind) {
			case "file":
				return new BlobSource(source.file);
			case "native-path":
			case "app-container-path":
				return isPreparedAssetUrl(source.path)
					? new UrlSource(source.path)
					: createFilePathSource(source.path);
			case "content-uri":
				return createAndroidContentSource(source.uri);
			default:
				return assertNever(source);
		}
	},
	async readBlob(source) {
		switch (source.kind) {
			case "file":
				return source.file;
			case "native-path":
			case "app-container-path":
				if (isRecordingSource(source.path)) {
					throw new Error("Continuous recordings must be read by range");
				}
				if (isPreparedAssetUrl(source.path)) return fetchBlob(source.path);
				await invokeCommand("media_allow_path", { path: source.path });
				return fetchBlob(convertFileSrc(source.path));
			case "content-uri":
				return readAndroidContentBlob(source.uri);
			default:
				return assertNever(source);
		}
	},
	createDisplayUrl(source) {
		switch (source.kind) {
			case "file":
				return URL.createObjectURL(source.file);
			case "native-path":
			case "app-container-path":
				return isRecordingSource(source.path)
					? source.path
					: convertFileSrc(source.path);
			case "content-uri":
				return source.uri;
			default:
				return assertNever(source);
		}
	},
	async isSourceAvailable(source) {
		try {
			switch (source.kind) {
				case "file":
					return true;
				case "native-path":
				case "app-container-path": {
					if (isPreparedAssetUrl(source.path)) {
						const head = await fetch(source.path, { method: "HEAD" });
						return head.ok;
					}
					await invokeCommand<number>("media_source_size", {
						path: source.path,
					});
					return true;
				}
				case "content-uri":
					await invokeCommand<number>("android_media_source_size", {
						uri: source.uri,
					});
					return true;
				default:
					return assertNever(source);
			}
		} catch {
			return false;
		}
	},
	async prepareWorkerSource(path) {
		if (isRecordingSource(path)) return path;
		await invokeCommand("media_allow_path", { path });
		return convertFileSrc(path);
	},
	async prepareNativeSource(file, signal, checkpoint) {
		const path = await writeToTemp(file, signal, checkpoint);
		return {
			source: { kind: "native-path", path },
			release: () => remove(path),
		};
	},
	async getSize(source) {
		switch (source.kind) {
			case "file":
				return source.file.size;
			case "native-path":
			case "app-container-path":
				if (source.path.startsWith("http://asset.localhost/")) {
					const head = await fetch(source.path, { method: "HEAD" });
					const len = head.headers.get("content-length");
					return len ? parseInt(len, 10) : 0;
				}
				return invokeCommand<number>("media_source_size", {
					path: source.path,
				});
			case "content-uri":
				return invokeCommand<number>("android_media_source_size", {
					uri: source.uri,
				});
			default:
				return assertNever(source);
		}
	},
	async readRange(source, start, end) {
		switch (source.kind) {
			case "file": {
				const clampedStart = Math.max(0, start);
				const clampedEnd = Math.min(source.file.size, end);
				if (clampedEnd <= clampedStart) return new Uint8Array(0);
				const slice = source.file.slice(clampedStart, clampedEnd);
				const buf = await slice.arrayBuffer();
				return new Uint8Array(buf);
			}
			case "native-path":
			case "app-container-path": {
				if (source.path.startsWith("http://asset.localhost/")) {
					const clampedStart = Math.max(0, start);
					const clampedEnd = Math.max(clampedStart, end);
					if (clampedEnd <= clampedStart) return new Uint8Array(0);
					const res = await fetch(source.path, {
						headers: { Range: `bytes=${clampedStart}-${clampedEnd - 1}` },
					});
					const buf = await res.arrayBuffer();
					return new Uint8Array(buf);
				}
				return new Uint8Array(
					await invokeCommand<ArrayBuffer>("media_read_range", {
						path: source.path,
						start,
						end,
					}),
				);
			}
			case "content-uri": {
				return readAndroidContentRange(source.uri, start, end);
			}
			default:
				return assertNever(source);
		}
	},
	async readRanges(source, ranges) {
		return new Uint8Array(
			await invokeCommand<ArrayBuffer>("media_read_ranges", {
				path: source.path,
				ranges,
			}),
		);
	},
};

(globalThis as Record<string, unknown>).__RIMECUT_NATIVE_MEDIA_INPUT_SOURCE__ =
	mediaInputSourceAdapter;

function isPreparedAssetUrl(path: string): boolean {
	return (
		path.startsWith("asset://") ||
		path.startsWith("http://asset.localhost/") ||
		path.startsWith("https://asset.localhost/")
	);
}

const MAX_CONTENT_BLOB_BYTES = 16 * 1024 * 1024;

function createFilePathSource(path: string): CustomSource {
	return new CustomSource({
		getSize: () => invokeCommand<number>("media_source_size", { path }),
		async read(start, end) {
			return new Uint8Array(
				await invokeCommand<ArrayBuffer>("media_read_range", {
					path,
					start,
					end,
				}),
			);
		},
		maxCacheSize: 8 * 1024 * 1024,
		prefetchProfile: "fileSystem",
	});
}

function createAndroidContentSource(uri: string): CustomSource {
	return new CustomSource({
		getSize: () => invokeCommand<number>("android_media_source_size", { uri }),
		async read(start, end) {
			const bytes = await readAndroidContentRange(uri, start, end);
			if (bytes.byteLength !== end - start) {
				throw new Error(
					`Android media range length mismatch: requested ${end - start}, received ${bytes.byteLength}`,
				);
			}
			return bytes;
		},
		maxCacheSize: 8 * 1024 * 1024,
		prefetchProfile: "fileSystem",
	});
}

async function readAndroidContentBlob(uri: string): Promise<Blob> {
	const size = await invokeCommand<number>("android_media_source_size", {
		uri,
	});
	if (size > MAX_CONTENT_BLOB_BYTES) {
		throw new Error(
			`Android media source is too large for Blob-only processing (${size} bytes)`,
		);
	}
	const bytes = await readAndroidContentRange(uri, 0, size);
	return new Blob([bytes.slice().buffer]);
}

async function readAndroidContentRange(
	uri: string,
	start: number,
	end: number,
): Promise<Uint8Array> {
	const response = await invokeCommand<ArrayBuffer>(
		"android_read_media_range",
		{
			uri,
			start,
			end,
		},
	);
	return new Uint8Array(response);
}
async function fetchBlob(url: string): Promise<Blob> {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Failed to read media source: ${response.status}`);
	}
	return response.blob();
}

function assertNever(value: never): never {
	throw new Error(`Unsupported media source: ${JSON.stringify(value)}`);
}
