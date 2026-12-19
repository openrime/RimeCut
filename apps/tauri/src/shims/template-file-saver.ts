import { save } from "@tauri-apps/plugin-dialog";
import { open, remove } from "@tauri-apps/plugin-fs";
import type { TemplateArchiveSink } from "../../../web/src/services/template/template-file-saver";
import { writeNativeFileBytes } from "./native-fs-write";

/**
 * Tauri override of the `.rimt` archive destination.
 *
 * The user-picked path is written with positioned fs-plugin writes in
 * bounded chunks — the same semantics as `PathChunkSink` and the
 * `writeToTemp` streaming fix. The old implementation materialized the
 * whole archive through `blob.arrayBuffer()` before `writeFile`, bounded
 * by nothing; that is the exact allocation class the 8 GB template crash
 * came from.
 */
export async function openTemplateArchiveSink(
	filename: string,
): Promise<TemplateArchiveSink> {
	const path = await save({
		defaultPath: filename,
		filters: [{ name: "RimeCut Template", extensions: ["rimt"] }],
		title: "Save RimeCut Template",
	});
	if (!path) {
		throw new DOMException("The save dialog was cancelled", "AbortError");
	}

	const handle = await open(path, {
		read: false,
		write: true,
		create: true,
		truncate: true,
	});
	return {
		async write(chunk) {
			await writeNativeFileBytes(handle, chunk);
		},
		async commit() {
			await handle.close();
		},
		async discard() {
			// Close first (the fs plugin has no abort), then delete the
			// partial file so failed saves stay atomic.
			await handle.close().catch(() => undefined);
			await remove(path).catch(() => undefined);
		},
	};
}

export type { ZipByteSink } from "../../../web/src/lib/templates/rimt-archive";
