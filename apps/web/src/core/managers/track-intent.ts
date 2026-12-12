import type { EditorSelectionSnapshot } from "@/lib/selection/editor-selection";
import type { ProjectDocument } from "@rimecut/api/headless";
import type { TimelineTrack, TScene } from "@/lib/timeline";

/** Read a track from the exact current Session document at the host dispatch boundary. */
export function trackFromDocument(
	document: ProjectDocument,
	sceneId: string,
	trackId: string,
): TimelineTrack {
	const payload = document.scenes.find(
		(scene) => scene.sceneId === sceneId,
	)?.payload;
	const scene = (
		payload && typeof payload === "object" && "scenePayload" in payload
			? payload.scenePayload
			: payload
	) as TScene | undefined;
	const track =
		scene &&
		[scene.tracks.main, ...scene.tracks.overlay, ...scene.tracks.audio].find(
			(track) => track.id === trackId,
		);
	if (!track) throw new Error("Track no longer exists at dispatch");
	return track;
}

/** UI references to a deleted track cannot survive successful publication. */
export function selectionWithoutTrack(
	snapshot: EditorSelectionSnapshot,
	trackId: string,
): EditorSelectionSnapshot {
	return {
		selectedElements: snapshot.selectedElements.filter(
			(entry) => entry.trackId !== trackId,
		),
		selectedKeyframes: snapshot.selectedKeyframes.filter(
			(entry) => entry.trackId !== trackId,
		),
		keyframeSelectionAnchor:
			snapshot.keyframeSelectionAnchor?.trackId === trackId
				? null
				: snapshot.keyframeSelectionAnchor,
		selectedMaskPoints:
			snapshot.selectedMaskPoints?.trackId === trackId
				? null
				: snapshot.selectedMaskPoints,
		selectedTransition:
			snapshot.selectedTransition?.trackId === trackId
				? null
				: snapshot.selectedTransition,
		...(snapshot.selectedMovement?.trackId === trackId
			? {}
			: { selectedMovement: snapshot.selectedMovement }),
	};
}
