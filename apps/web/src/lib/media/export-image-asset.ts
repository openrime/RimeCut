import type { MediaAsset } from "./types";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import {
	pickExportSaveTarget,
	writeExportBlob,
} from "@/lib/export/save-target";
import { sanitizeFilename } from "@/lib/export/streaming-output";

/** Export an existing image asset without rendering or modifying the project. */
export async function exportImageAsset(
	asset: MediaAsset,
): Promise<string | null> {
	if (asset.type !== "image") throw new Error("Select an image asset");
	const filename = sanitizeFilename(asset.name);
	const extension = filename.match(/\.[a-z0-9]+$/i)?.[0] ?? ".png";
	const mimeType =
		asset.source.kind === "file" && asset.source.file.type
			? asset.source.file.type
			: extension.toLowerCase() === ".jpg" ||
					extension.toLowerCase() === ".jpeg"
				? "image/jpeg"
				: `image/${extension.slice(1).toLowerCase()}`;
	const target = await pickExportSaveTarget({
		suggestedName: filename.endsWith(extension)
			? filename
			: `${filename}${extension}`,
		extension,
		mimeType,
	});
	if (!target) return null;
	const blob = await mediaInputSourceAdapter.readBlob(asset.source);
	await writeExportBlob({ target, blob });
	return target.filename;
}
