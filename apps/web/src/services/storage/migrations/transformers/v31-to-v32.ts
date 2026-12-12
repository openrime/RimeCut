import type { MigrationResult, ProjectRecord } from "./types";
import { getProjectId, isRecord } from "./utils";

/** Rename the legacy Control Points panorama value without changing Direct. */
export function transformProjectV31ToV32({
	project,
}: {
	project: ProjectRecord;
}): MigrationResult<ProjectRecord> {
	if (!getProjectId({ project }))
		return { project, skipped: true, reason: "no project id" };
	if (typeof project.version !== "number")
		return { project, skipped: true, reason: "invalid version" };
	if (project.version >= 32)
		return { project, skipped: true, reason: "already v32" };
	if (project.version !== 31)
		return { project, skipped: true, reason: "not v31" };
	const next = {
		...project,
		scenes: Array.isArray(project.scenes)
			? project.scenes.map(migrateScene)
			: project.scenes,
		version: 32,
	};
	return { project: next, skipped: false };
}

function migrateScene(scene: unknown): unknown {
	if (!isRecord(scene) || !isRecord(scene.tracks)) return scene;
	const tracks = { ...scene.tracks };
	for (const key of ["main", "overlay", "audio"]) {
		const value = tracks[key];
		if (Array.isArray(value))
			tracks[key] = value.map((track) => migrateTrack(track));
		else if (isRecord(value)) tracks[key] = migrateTrack(value);
	}
	return { ...scene, tracks };
}

function migrateTrack(track: unknown): unknown {
	if (!isRecord(track) || !Array.isArray(track.elements)) return track;
	return {
		...track,
		elements: track.elements.map((element) => migrateElement(element)),
	};
}

function migrateElement(element: unknown): unknown {
	if (!isRecord(element) || !isRecord(element.params)) return element;
	if (element.params["panorama.stitchMode"] !== "controlpts-logical")
		return element;
	return {
		...element,
		params: { ...element.params, "panorama.stitchMode": "adaptive" },
	};
}
