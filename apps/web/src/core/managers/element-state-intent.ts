import type {
	ProjectDocument,
	TimelineBatchOperation,
} from "@rimecut/api/headless";
import type { SceneTracks, TimelineElement, TScene } from "@/lib/timeline";
import {
	canElementBeHidden,
	canElementHaveAudio,
} from "@/lib/timeline/element-utils";
import type { ParameterElementUpdate } from "./parameter-intent";

export function documentScene(
	document: ProjectDocument,
	sceneId: string,
): TScene {
	const payload = document.scenes.find(
		(scene) => scene.sceneId === sceneId,
	)?.payload;
	const scene =
		payload && typeof payload === "object" && "scenePayload" in payload
			? payload.scenePayload
			: payload;
	if (!scene || typeof scene !== "object" || !("tracks" in scene))
		throw new Error("Element edit scene missing at dispatch");
	return scene as TScene;
}
export function elementInTracks(
	tracks: SceneTracks,
	trackId: string,
	elementId: string,
): TimelineElement | undefined {
	return [...tracks.overlay, tracks.main, ...tracks.audio]
		.find((track) => track.id === trackId)
		?.elements.find((element) => element.id === elementId);
}

function matchingElements(
	tracks: SceneTracks,
	trackId: string,
	elementId: string,
): TimelineElement[] {
	return (
		[...tracks.overlay, tracks.main, ...tracks.audio]
			.find((track) => track.id === trackId)
			?.elements.filter((element) => element.id === elementId) ?? []
	);
}
export function isElementStateOnlyUpdate(
	update: ParameterElementUpdate,
): boolean {
	return Object.keys(update.patch).every(
		(key) => key === "hidden" || key === "isSourceAudioEnabled",
	);
}
export function elementStateOperations(
	tracks: SceneTracks,
	updates: readonly ParameterElementUpdate[],
): TimelineBatchOperation[] {
	const refs = new Map<string, TimelineBatchOperation>();
	for (const { trackId, elementId, patch } of updates) {
		if (
			Object.keys(patch).length === 0 ||
			!elementInTracks(tracks, trackId, elementId)
		)
			continue;
		for (const value of Object.values(patch))
			if (typeof value !== "boolean")
				throw new Error("Element state flags must be booleans");
		const key = `${trackId}\u0000${elementId}`;
		refs.set(key, {
			kind: "timeline.set-element-state",
			payload: {
				payloadVersion: 1,
				elementId,
				sourceTrackId: trackId,
				...refs.get(key)?.payload,
				...patch,
			},
		});
	}
	return [...refs.values()];
}
export function visibilityOperations(
	tracks: SceneTracks,
	references: readonly { trackId: string; elementId: string }[],
): TimelineBatchOperation[] {
	const refs = new Map<
		string,
		{ trackId: string; elementId: string; matches: TimelineElement[] }
	>();
	for (const reference of references) {
		const matches = matchingElements(
			tracks,
			reference.trackId,
			reference.elementId,
		);
		if (matches.length && matches.every(canElementBeHidden))
			refs.set(`${reference.trackId}\u0000${reference.elementId}`, {
				...reference,
				matches,
			});
	}
	const hidden = [...refs.values()].some(({ matches }) =>
		matches.some((element) => canElementBeHidden(element) && !element.hidden),
	);
	return elementStateOperations(
		tracks,
		[...refs.values()].map(({ trackId, elementId }) => ({
			trackId,
			elementId,
			patch: { hidden },
		})),
	);
}

export function muteOperations(
	tracks: SceneTracks,
	references: readonly { trackId: string; elementId: string }[],
): TimelineBatchOperation[] {
	const refs = new Map<
		string,
		{ trackId: string; elementId: string; matches: TimelineElement[] }
	>();
	for (const reference of references) {
		const matches = matchingElements(
			tracks,
			reference.trackId,
			reference.elementId,
		);
		if (matches.length && matches.every(canElementHaveAudio))
			refs.set(`${reference.trackId}\u0000${reference.elementId}`, {
				...reference,
				matches,
			});
	}
	const muted = [...refs.values()].some(({ matches }) =>
		matches.some((element) => !element.params.muted),
	);
	return [...refs.values()].map(({ trackId, elementId }) => ({
		kind: "timeline.set-params",
		payload: {
			payloadVersion: 1,
			elementId,
			sourceTrackId: trackId,
			mode: "merge",
			params: { muted },
		},
	}));
}
