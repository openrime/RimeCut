import { open, remove, rename } from "@tauri-apps/plugin-fs";
import type { ExportSaveTarget } from "@/lib/export/save-target";
import { saveExportDialog } from "../tauri/file-dialog";
import { invokeCommand } from "../tauri/commands";

export function isExportSaveTargetPickerSupported(): boolean {
	return true;
}

/**
 * Picks the export save destination through the host save dialog. Returns a
 * path (or `content://` URI on Android) the fs plugin is scoped to write;
 * `null` keeps the caller on the default destination.
 */
export async function pickExportSaveTarget({
	suggestedName,
	extension,
	mimeType,
}: {
	suggestedName: string;
	extension: string;
	mimeType: string;
}): Promise<ExportSaveTarget | null> {
	const path = await saveExportDialog(
		suggestedName,
		mimeType.startsWith("image/") ? extension.replace(/^\./, "") : undefined,
	);
	if (!path) return null;
	return { filename: basename(path), handle: path };
}

export async function writeExportBlob({
	target,
	blob,
}: {
	target: ExportSaveTarget;
	blob: Blob;
}): Promise<void> {
	if (typeof target.handle !== "string") {
		throw new Error("PNG save target requires a native file path");
	}
	const bytes = new Uint8Array(await blob.arrayBuffer());
	const path = target.handle;
	// Content URIs are granted documents, not filesystem paths with siblings.
	const temporaryPath = path.startsWith("content://")
		? null
		: `${path}.${crypto.randomUUID()}.tmp`;
	if (temporaryPath) {
		await invokeCommand("media_allow_path", { path: temporaryPath });
	}
	const file = await open(temporaryPath ?? path, {
		read: false,
		write: true,
		...(temporaryPath ? { createNew: true } : { create: true, truncate: true }),
	});
	let closed = false;
	try {
		let offset = 0;
		while (offset < bytes.byteLength) {
			const written = await file.write(bytes.subarray(offset));
			if (written <= 0) throw new Error("PNG file write made no progress");
			offset += written;
		}
		await file.close();
		closed = true;
		if (temporaryPath) await rename(temporaryPath, path);
	} catch (error) {
		if (!closed) await file.close().catch(() => undefined);
		if (temporaryPath) await remove(temporaryPath).catch(() => undefined);
		throw error;
	}
}

function basename(path: string): string {
	const parts = path.split(/[\\/]/);
	return parts[parts.length - 1] || path;
}
