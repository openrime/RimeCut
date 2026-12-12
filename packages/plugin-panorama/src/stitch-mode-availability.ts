/**
 * Stitch-mode availability, driven by the framework's provider catalog.
 *
 * There is no framework-owned mode list: the available modes are exactly the
 * modes the registered providers can serve (see `stitch-providers.ts`). This
 * module stores the UI/param/skill snapshot with the default Direct mode first.
 */
export type PanoramaStitchMode = string;

let availableModes: readonly PanoramaStitchMode[] = [];

export function setAvailableStitchModes(
	modes: readonly PanoramaStitchMode[],
): void {
	const orderedModes = [...new Set(modes)];
	const directIndex = orderedModes.indexOf("direct");
	if (directIndex > 0) {
		orderedModes.splice(directIndex, 1);
		orderedModes.unshift("direct");
	}
	availableModes = orderedModes;
}

export function getAvailableStitchModes(): readonly PanoramaStitchMode[] {
	return availableModes;
}

export function canSelectStitchMode(mode: string): boolean {
	return availableModes.includes(mode);
}

/**
 * Resolve a stored mode to one this build can serve. Unavailable values fall
 * back to the first available mode; with no providers the stored string is
 * returned unchanged so a project keeps its content.
 */
export function resolveSelectableStitchMode(
	storedMode: unknown,
): PanoramaStitchMode {
	if (typeof storedMode === "string" && canSelectStitchMode(storedMode)) {
		return storedMode;
	}
	const first = availableModes[0];
	if (first !== undefined) return first;
	return typeof storedMode === "string" ? storedMode : "";
}
