import type { MigrationResult, ProjectRecord } from "./types";
import { getProjectId, isRecord } from "./utils";

export function transformProjectV30ToV31({
	project,
}: {
	project: ProjectRecord;
}): MigrationResult<ProjectRecord> {
	if (!getProjectId({ project })) {
		return { project, skipped: true, reason: "no project id" };
	}

	const version = project.version;
	if (typeof version !== "number") {
		return { project, skipped: true, reason: "invalid version" };
	}
	if (version >= 31) {
		return { project, skipped: true, reason: "already v31" };
	}
	if (version !== 30) {
		return { project, skipped: true, reason: "not v30" };
	}

	return {
		project: {
			...migrateProject({ project }),
			version: 31,
		},
		skipped: false,
	};
}

function migrateProject({
	project,
}: {
	project: ProjectRecord;
}): ProjectRecord {
	const nextProject = { ...project };
	if (Array.isArray(project.scenes)) {
		nextProject.scenes = project.scenes.map((scene) => migrateScene({ scene }));
	}
	return nextProject;
}

function migrateScene({ scene }: { scene: unknown }): unknown {
	if (!isRecord(scene)) return scene;
	const nextScene = { ...scene };

	if (isRecord(scene.tracks)) {
		nextScene.tracks = migrateTracks({ tracks: scene.tracks });
	}

	return nextScene;
}

function migrateTracks({
	tracks,
}: {
	tracks: Record<string, unknown>;
}): Record<string, unknown> {
	const nextTracks = { ...tracks };

	if (isRecord(tracks.main)) {
		nextTracks.main = migrateTrack({ track: tracks.main });
	}

	if (Array.isArray(tracks.overlay)) {
		nextTracks.overlay = tracks.overlay.map((track) =>
			isRecord(track) ? migrateTrack({ track }) : track,
		);
	}

	if (Array.isArray(tracks.audio)) {
		nextTracks.audio = tracks.audio.map((track) =>
			isRecord(track) ? migrateTrack({ track }) : track,
		);
	}

	return nextTracks;
}

function migrateTrack({
	track,
}: {
	track: Record<string, unknown>;
}): Record<string, unknown> {
	const nextTrack = { ...track };

	if (Array.isArray(track.elements)) {
		nextTrack.elements = track.elements.map((element) =>
			isRecord(element) ? migrateElement({ element }) : element,
		);
	}

	return nextTrack;
}

function migrateElement({
	element,
}: {
	element: Record<string, unknown>;
}): Record<string, unknown> {
	const nextElement = { ...element };

	if (Array.isArray(element.masks)) {
		nextElement.masks = element.masks.map((mask) =>
			isRecord(mask) ? migrateMask({ mask }) : mask,
		);
	}

	return nextElement;
}

function migrateMask({
	mask,
}: {
	mask: Record<string, unknown>;
}): Record<string, unknown> {
	if (mask.type === "custom") {
		return { ...mask, type: "freeform" };
	}
	return mask;
}
