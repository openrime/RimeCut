import { invokeCommand } from "../tauri/commands";
import { writeExportBlob } from "./native-save-target";

/** Reuse the existing native temporary-file + close + rename commit path. */
export async function pickProjectFileDestination(filename: string) {
	const path = await invokeCommand<string | null>("dialog_pick_save_path", {
		defaultPath: filename,
		filters: [{ name: "RimeCut Project", extensions: ["rimp"] }],
		title: "Export RimeCut Project",
	});
	if (!path) return null;
	// SAF document providers do not offer sibling atomic rename. Refuse rather
	// than truncate a valid project before the replacement is committed.
	if (path.startsWith("content://"))
		throw new Error(
			"Atomic project save is unavailable for this document provider",
		);
	return {
		async write(text: string): Promise<void> {
			await writeExportBlob({
				target: { filename, handle: path },
				blob: new Blob([text], { type: "application/json" }),
			});
		},
	};
}

const MAX_PROJECT_AUTHORIZE_BATCH = 512;

/**
 * A project file itself never authorizes native filesystem access. User
 * confirmation and read-grant persistence are owned by the Rust host command.
 */
export async function authorizeProjectMediaLocator(
	locators: readonly string[],
): Promise<boolean> {
	if (
		locators.length === 0 ||
		locators.some(
			(locator) =>
				!locator ||
				/^(?:https?:|asset:)/i.test(locator) ||
				locator.includes(String.fromCharCode(0)),
		)
	)
		return false;
	const unique = Array.from(new Set(locators));
	for (let i = 0; i < unique.length; i += MAX_PROJECT_AUTHORIZE_BATCH) {
		const batch = unique.slice(i, i + MAX_PROJECT_AUTHORIZE_BATCH);
		const approved = await invokeCommand<boolean>(
			"media_authorize_project_paths",
			{ paths: batch },
		);
		if (!approved) return false;
	}
	return true;
}
