import type { MediaSource } from "@rimecut/api";
import { BlobSource, type Source, UrlSource } from "mediabunny";

interface MediaInputSourceAdapter {
	create(source: MediaSource): Source;
}

export const mediaInputSourceAdapter: MediaInputSourceAdapter = {
	create(source) {
		const native = (globalThis as Record<string, unknown>)
			.__RIMECUT_NATIVE_MEDIA_INPUT_SOURCE__ as
			| MediaInputSourceAdapter
			| undefined;
		if (native) return native.create(source);
		switch (source.kind) {
			case "file":
				return new BlobSource(source.file);
			case "native-path":
				return new UrlSource(convertTauriFileSource(source.path));
			case "app-container-path":
				return new UrlSource(convertTauriFileSource(source.path));
			case "content-uri":
				return new UrlSource(source.uri);
			default:
				return assertNever(source);
		}
	},
};

function convertTauriFileSource(path: string): string {
	const internals = (
		globalThis as typeof globalThis & {
			__TAURI_INTERNALS__?: {
				convertFileSrc(filePath: string, protocol: string): string;
			};
		}
	).__TAURI_INTERNALS__;
	if (!internals) {
		throw new Error("Path-backed media sources require a Tauri host");
	}
	return internals.convertFileSrc(path, "asset");
}

function assertNever(value: never): never {
	throw new Error(`Unsupported media source: ${JSON.stringify(value)}`);
}
