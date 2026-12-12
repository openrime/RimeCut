/**
 * Pre-picked export save destination for the export dialog.
 *
 * Web baseline uses the File System Access `showSaveFilePicker`, so the muxed
 * export streams directly into the user-chosen file instead of the browser
 * download folder. Hosts without the picker (Tauri) replace this module with a
 * shim that returns a native path string as the handle.
 */

export interface ExportSaveTarget {
	/** File name (without directory) the user chose, for display. */
	readonly filename: string;
	/**
	 * Destination handle. On Web this is the `FileSystemFileHandle` returned by
	 * `showSaveFilePicker`; on Tauri it is the absolute path (or `content://`
	 * URI) chosen through the host save dialog.
	 */
	readonly handle: FileSystemFileHandle | string;
}

interface SaveFilePickerTypeEntry {
	description: string;
	accept: Record<string, string[]>;
}

interface SaveFilePickerOptions {
	suggestedName?: string;
	types?: SaveFilePickerTypeEntry[];
	excludeAcceptAllOption?: boolean;
}

type SaveFilePicker = (
	options?: SaveFilePickerOptions,
) => Promise<FileSystemFileHandle>;

function getSaveFilePicker(): SaveFilePicker | undefined {
	if (typeof window === "undefined") return undefined;
	return (window as Window & { showSaveFilePicker?: SaveFilePicker })
		.showSaveFilePicker;
}

export function isExportSaveTargetPickerSupported(): boolean {
	return typeof getSaveFilePicker() === "function";
}

/**
 * Asks the user where to save the export. Returns `null` when the picker is
 * unavailable or the user cancelled, leaving the caller on the default
 * destination.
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
	const picker = getSaveFilePicker();
	if (!picker) return null;
	try {
		const handle = await picker.call(window, {
			suggestedName,
			types: [
				{
					description: mimeType.startsWith("image/") ? "Image" : "Video",
					accept: { [mimeType]: [extension] },
				},
			],
		});
		return { filename: handle.name || suggestedName, handle };
	} catch (error) {
		if (error instanceof DOMException && error.name === "AbortError") {
			return null;
		}
		throw error;
	}
}

/** Writes existing media bytes to a previously selected save target. */
export async function writeExportBlob({
	target,
	blob,
}: {
	target: ExportSaveTarget;
	blob: Blob;
}): Promise<void> {
	const handle = target.handle;
	if (
		typeof handle !== "object" ||
		handle === null ||
		typeof handle.createWritable !== "function"
	) {
		throw new Error("Export save target does not support file handles");
	}
	const writable = await handle.createWritable();
	try {
		await writable.write(blob);
		await writable.close();
	} catch (error) {
		try {
			await writable.abort?.();
		} catch {
			// Preserve the original write or close failure.
		}
		throw error;
	}
}
