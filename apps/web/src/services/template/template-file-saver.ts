import type { ZipByteSink } from "@/lib/templates/rimt-archive";

/**
 * `.rimt` archive destination on the Web baseline.
 *
 * Bytes stream into the user-picked file through the File System Access
 * `createWritable()` — the same destination shape the export save path
 * uses. No Blob proportional to the archive is ever created; the anchor
 * download fallback streams through an object URL backed by... nothing yet,
 * so it collects the archive into a Blob as a last resort only when the
 * picker API is unavailable (Safari and friends). That fallback keeps its
 * historical crash risk only for hosts without the picker; Tauri overrides
 * this module entirely with positioned fs-plugin writes.
 */

export interface TemplateArchiveSink {
	write(chunk: Uint8Array): Promise<void>;
	commit(): Promise<void>;
	discard(): Promise<void>;
}

function browserByteChunk(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
	return chunk.buffer instanceof ArrayBuffer
		? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
		: new Uint8Array(chunk);
}

export async function openTemplateArchiveSink(
	filename: string,
): Promise<TemplateArchiveSink> {
	const picker = (
		window as Window & {
			showSaveFilePicker?: (options?: {
				suggestedName?: string;
				types?: Array<{
					description: string;
					accept: Record<string, string[]>;
				}>;
			}) => Promise<FileSystemFileHandle>;
		}
	).showSaveFilePicker;

	if (picker) {
		const handle = await picker.call(window, {
			suggestedName: filename,
			types: [
				{
					description: "RimeCut Template",
					accept: { "application/zip": [".rimt"] },
				},
			],
		});
		const writable = await handle.createWritable();
		return {
			async write(chunk) {
				await writable.write(browserByteChunk(chunk));
			},
			async commit() {
				await writable.close();
			},
			async discard() {
				await writable.abort();
			},
		};
	}

	// Fallback without the File System Access API: collect into a Blob and
	// download via an object URL. The archive is small when media is encoded
	// to used ranges (the 8 GB failure mode this module's consumers fixed),
	// so a Blob destination is acceptable only on hosts lacking the picker.
	const parts: BlobPart[] = [];
	return {
		async write(chunk) {
			parts.push(browserByteChunk(chunk));
		},
		async commit() {
			const blob = new Blob(parts, { type: "application/zip" });
			parts.length = 0;
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = filename;
			document.body.appendChild(anchor);
			anchor.click();
			anchor.remove();
			URL.revokeObjectURL(url);
		},
		async discard() {
			parts.length = 0;
		},
	};
}

export type { ZipByteSink };
