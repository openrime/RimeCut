import { readFile, stat } from "@tauri-apps/plugin-fs";
import type { StreamingExportOutput } from "@/lib/export/streaming-output";

/**
 * `StreamingExportOutput` backed by a file the native codec pipeline already
 * wrote to disk. Nothing is copied into the JS heap unless {@link
 * StreamingExportOutput.toBlob} is called explicitly.
 */
export function createNativeFileOutput({
	path,
	filename,
}: {
	path: string;
	filename: string;
}): StreamingExportOutput {
	let byteLength = 0;
	let sizeKnown = false;

	const ensureSize = async (): Promise<number> => {
		if (!sizeKnown) {
			const info = await stat(path);
			byteLength = info.size;
			sizeKnown = true;
		}
		return byteLength;
	};

	return {
		filename,
		mimeType: "video/mp4",
		byteLength: () => byteLength,
		async toBlob() {
			const bytes = await readFile(path);
			byteLength = bytes.byteLength;
			sizeKnown = true;
			return new Blob([bytes], { type: "video/mp4" });
		},
		async close() {
			await ensureSize();
		},
		async discard() {
			// The native pipeline owns the output file's lifecycle; nothing
			// to clean up here.
		},
	};
}
