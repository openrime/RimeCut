import { confirm, save } from "@tauri-apps/plugin-dialog";
import { writeExportBlob } from "./native-save-target";

/** Reuse the existing native temporary-file + close + rename commit path. */
export async function pickProjectFileDestination(filename: string) {
	const path = await save({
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

/** A project file itself never authorizes native filesystem access. */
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
	const preview = locators.slice(0, 5).join("\n");
	const remainder =
		locators.length > 5 ? `\n… ${locators.length - 5} more` : "";
	return confirm(
		`Allow this imported project to read ${locators.length} local media file(s)?\n\n${preview}${remainder}`,
		{ title: "Restore project media", kind: "warning" },
	);
}
