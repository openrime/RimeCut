import { remove } from "@tauri-apps/plugin-fs";
import type { ExportSaveTarget } from "@/lib/export/save-target";
import { saveExportDialog } from "../tauri/file-dialog";
import { invokeNative } from "../tauri/native-plugin";
import {
	NATIVE_FS_WRITE_CHUNK_BYTES,
	invokeExportBinaryWrite,
	writeAtomicNativeFileBlob,
} from "./native-fs-write";

declare const __TAURI_PLATFORM__: string;
const IS_IOS =
	typeof __TAURI_PLATFORM__ === "string" && __TAURI_PLATFORM__ === "ios";

export function isExportSaveTargetPickerSupported(): boolean {
	return true;
}

/**
 * Picks the export save destination through the host save dialog. Returns a
 * path (or `content://` URI on Android) the host is authorized to write;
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
		throw new Error("Export save target requires a native file path");
	}
	const path = target.handle;
	if (path.startsWith("content://")) {
		await writeAndroidContentUriBlob(path, blob);
		return;
	}
	const sinkId = `blob-${crypto.randomUUID()}`;
	await writeAtomicNativeFileBlob({
		path,
		sinkId,
		blob,
	});
	if (
		IS_IOS &&
		isVideoOutput(path, blob.type) &&
		(typeof document === "undefined" ||
			document.body?.dataset?.testSuppressDownload !== "true")
	) {
		try {
			await invokeNative("native-codec", "export_save_to_photos", { path });
		} finally {
			await remove(path).catch(() => undefined);
		}
	}
}

async function writeAndroidContentUriBlob(
	uri: string,
	blob: Blob,
): Promise<void> {
	const total = blob.size;
	if (total === 0) {
		await invokeExportBinaryWrite(
			"android_write_export_buffer",
			new Uint8Array(0),
			{
				"x-output-uri": uri,
				"x-output-final": "1",
			},
		);
		return;
	}
	let offset = 0;
	try {
		while (offset < total) {
			const end = Math.min(offset + NATIVE_FS_WRITE_CHUNK_BYTES, total);
			const isFinal = end >= total;
			const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
			await invokeExportBinaryWrite("android_write_export_buffer", chunk, {
				"x-output-uri": uri,
				"x-output-final": isFinal ? "1" : "0",
			});
			offset = end;
		}
	} catch (error) {
		await invokeExportBinaryWrite(
			"android_write_export_buffer",
			new Uint8Array(0),
			{
				"x-output-uri": uri,
				"x-output-abort": "1",
			},
		).catch(() => undefined);
		throw error;
	}
}

export function isVideoOutput(path: string, mimeType: string): boolean {
	return mimeType.startsWith("video/") || /\.(?:mp4|mov|m4v)$/i.test(path);
}

export function basename(path: string): string {
	const parts = path.split(/[\\/]/);
	return parts[parts.length - 1] || path;
}
