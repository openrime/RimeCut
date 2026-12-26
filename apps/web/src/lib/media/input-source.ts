import type { MediaSource } from "@rimecut/api";
import { BlobSource, type Source } from "mediabunny";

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
	setWorkerInvoke?(
		invoke:
			| (<T>(command: string, payload?: Record<string, unknown>) => Promise<T>)
			| null,
	): void;
	getSize(source: MediaSource): Promise<number>;
	readRange(
		source: MediaSource,
		start: number,
		end: number,
	): Promise<Uint8Array>;
	/** Optional native-path transport; file/URI readers retain readRange. */
	readRanges?(
		source: Extract<
			MediaSource,
			{ kind: "native-path" | "app-container-path" }
		>,
		ranges: readonly { start: number; end: number }[],
	): Promise<Uint8Array>;
}

export const mediaInputSourceAdapter: MediaInputSourceAdapter = {
	create(source) {
		switch (source.kind) {
			case "file":
				return new BlobSource(source.file);
			case "native-path":
				throw unsupportedSource(source.kind);
			case "app-container-path":
				throw unsupportedSource(source.kind);
			case "content-uri":
				throw unsupportedSource(source.kind);
			default:
				return assertNever(source);
		}
	},
	async readBlob(source) {
		switch (source.kind) {
			case "file":
				return source.file;
			case "native-path":
				throw unsupportedSource(source.kind);
			case "app-container-path":
				throw unsupportedSource(source.kind);
			case "content-uri":
				throw unsupportedSource(source.kind);
			default:
				return assertNever(source);
		}
	},
	createDisplayUrl(source) {
		switch (source.kind) {
			case "file":
				return URL.createObjectURL(source.file);
			case "native-path":
				throw unsupportedSource(source.kind);
			case "app-container-path":
				throw unsupportedSource(source.kind);
			case "content-uri":
				throw unsupportedSource(source.kind);
			default:
				return assertNever(source);
		}
	},
	async getSize(source) {
		if (source.kind === "file") {
			return source.file.size;
		}
		throw unsupportedSource(source.kind);
	},
	async readRange(source, start, end) {
		if (source.kind === "file") {
			const clampedStart = Math.max(0, start);
			const clampedEnd = Math.min(source.file.size, end);
			if (clampedEnd <= clampedStart) return new Uint8Array(0);
			const slice = source.file.slice(clampedStart, clampedEnd);
			const buf = await slice.arrayBuffer();
			return new Uint8Array(buf);
		}
		throw unsupportedSource(source.kind);
	},
};

function unsupportedSource(kind: Exclude<MediaSource["kind"], "file">): Error {
	return new Error(`Media source "${kind}" is not readable in a web build`);
}

function assertNever(value: never): never {
	throw new Error(`Unsupported media source: ${JSON.stringify(value)}`);
}
