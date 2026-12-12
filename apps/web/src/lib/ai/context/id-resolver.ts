import { EditorCore } from "@/core";
import type {
	TimelineElement,
	TimelineTrack,
	SceneTracks,
} from "@/lib/timeline/types";

function getAllElementsWithTrack(
	tracks: SceneTracks,
): { element: TimelineElement; track: TimelineTrack }[] {
	const result: { element: TimelineElement; track: TimelineTrack }[] = [];
	for (const el of tracks.main.elements)
		result.push({ element: el, track: tracks.main });
	for (const t of tracks.overlay)
		for (const el of t.elements) result.push({ element: el, track: t });
	for (const t of tracks.audio)
		for (const el of t.elements) result.push({ element: el, track: t });
	return result;
}

function getAllTracks(tracks: SceneTracks): TimelineTrack[] {
	return [tracks.main, ...tracks.overlay, ...tracks.audio];
}

export function resolveElement(
	query: string,
): { element: TimelineElement; track: TimelineTrack } | null {
	const editor = EditorCore.getInstance();
	const scene = editor.scenes.getActiveSceneOrNull();
	if (!scene) return null;

	const all = getAllElementsWithTrack(scene.tracks);
	if (all.length === 0) return null;

	const exact = all.find(({ element }) => element.id === query);
	if (exact) return exact;

	const prefix = all.filter(({ element }) => element.id.startsWith(query));
	if (prefix.length === 1) return prefix[0];

	const byName = all.filter(({ element }) =>
		element.name.toLowerCase().includes(query.toLowerCase()),
	);
	if (byName.length === 1) return byName[0];

	const indexMatch = query.match(/^(\d+)$/);
	if (indexMatch) {
		const idx = parseInt(indexMatch[1]);
		if (idx >= 0 && idx < all.length) return all[idx];
	}

	return null;
}

export function resolveTrack(query: string): TimelineTrack | null {
	const editor = EditorCore.getInstance();
	const scene = editor.scenes.getActiveSceneOrNull();
	if (!scene) return null;

	if (query === "main") return scene.tracks.main;

	const overlayMatch = query.match(/^overlay[- ]?(\d+)$/i);
	if (overlayMatch) {
		const idx = parseInt(overlayMatch[1]);
		return scene.tracks.overlay[idx] ?? null;
	}

	const audioMatch = query.match(/^audio[- ]?(\d+)$/i);
	if (audioMatch) {
		const idx = parseInt(audioMatch[1]);
		return scene.tracks.audio[idx] ?? null;
	}

	const all = getAllTracks(scene.tracks);

	const exact = all.find((t) => t.id === query);
	if (exact) return exact;

	const prefix = all.filter((t) => t.id.startsWith(query));
	if (prefix.length === 1) return prefix[0];

	const byName = all.filter((t) =>
		t.name.toLowerCase().includes(query.toLowerCase()),
	);
	if (byName.length === 1) return byName[0];

	return null;
}

export function findTrackForElement(elementId: string): TimelineTrack | null {
	const editor = EditorCore.getInstance();
	const scene = editor.scenes.getActiveSceneOrNull();
	if (!scene) return null;

	const all = getAllTracks(scene.tracks);
	return all.find((t) => t.elements.some((e) => e.id === elementId)) ?? null;
}
