import { getElementKeyframes } from "@/lib/animation";
import type { SceneTracks } from "@/lib/timeline";
import type { SnapPoint } from "@/lib/timeline/snap-utils";

export function getAnimationKeyframeSnapPointsForTimeline({
	tracks,
	excludeElementIds,
}: {
	tracks: SceneTracks;
	excludeElementIds?: Set<string>;
}): SnapPoint[] {
	const snapPoints: SnapPoint[] = [];
	const orderedTracks = [...tracks.overlay, tracks.main, ...tracks.audio];

	for (const track of orderedTracks) {
		for (const element of track.elements) {
			if (excludeElementIds?.has(element.id)) {
				continue;
			}

			for (const keyframe of getElementKeyframes({
				element,
			})) {
				if (keyframe.time < 0 || keyframe.time > element.duration) {
					continue;
				}
				snapPoints.push({
					time: (element.startTime + keyframe.time) as unknown as number,
					type: "keyframe",
					elementId: element.id,
					trackId: track.id,
				});
			}
		}
	}

	return snapPoints;
}
