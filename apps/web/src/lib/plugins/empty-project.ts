/** Fail closed: only the known, legacy-shaped blank project may defer content. */
export function isSafeEmptyProject(
	value: unknown,
	mediaCount: number,
): boolean {
	if (mediaCount !== 0 || !value || typeof value !== "object") return false;
	const project = value as Record<string, unknown>;
	const allowed = new Set([
		"metadata",
		"scenes",
		"currentSceneId",
		"settings",
		"version",
		"timelineViewState",
		"projectSchemaVersion",
		"providers",
		"providerConfig",
	]);
	if (Object.keys(project).some((key) => !allowed.has(key))) return false;
	const metadata = project.metadata;
	if (!metadata || typeof metadata !== "object") return false;
	const metadataKeys = new Set([
		"id",
		"name",
		"thumbnail",
		"duration",
		"createdAt",
		"updatedAt",
	]);
	if (Object.keys(metadata).some((key) => !metadataKeys.has(key))) return false;
	const settings = project.settings;
	if (!settings || typeof settings !== "object") return false;
	const settingsKeys = new Set([
		"fps",
		"canvasSize",
		"canvasSizeMode",
		"lastCustomCanvasSize",
		"originalCanvasSize",
		"background",
	]);
	if (Object.keys(settings).some((key) => !settingsKeys.has(key))) return false;
	if (
		[project.providers, project.providerConfig].some(
			(entry) =>
				entry !== undefined &&
				(!entry || typeof entry !== "object" || Object.keys(entry).length > 0),
		)
	)
		return false;
	if (
		project.timelineViewState !== undefined ||
		project.projectSchemaVersion !== undefined
	)
		return false;
	if (!Array.isArray(project.scenes) || project.scenes.length !== 1)
		return false;
	const scene = project.scenes[0];
	if (
		!scene ||
		typeof scene !== "object" ||
		!scene.tracks ||
		scene.isMain !== true
	)
		return false;
	if (
		Object.keys(scene).some(
			(key) =>
				![
					"id",
					"name",
					"isMain",
					"order",
					"tracks",
					"bookmarks",
					"createdAt",
					"updatedAt",
				].includes(key),
		)
	)
		return false;
	if (!Array.isArray(scene.bookmarks) || scene.bookmarks.length > 0)
		return false;
	const tracks = scene.tracks;
	if (!tracks || typeof tracks !== "object") return false;
	return (
		Object.keys(tracks).every((key) =>
			["main", "overlay", "audio"].includes(key),
		) &&
		Array.isArray(tracks.overlay) &&
		tracks.overlay.length === 0 &&
		Array.isArray(tracks.audio) &&
		tracks.audio.length === 0 &&
		tracks.main &&
		typeof tracks.main === "object" &&
		Array.isArray(tracks.main.elements) &&
		tracks.main.elements.length === 0 &&
		Object.keys(tracks.main).every((key) =>
			["id", "name", "type", "elements", "muted", "hidden"].includes(key),
		)
	);
}
