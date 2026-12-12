import type { TimelineTrack, VideoElement } from "@/lib/timeline/types";

/**
 * Shared A-source anchor resolution (design §3.2/§4.2). One
 * implementation consumed by BOTH the renderer (scene-builder) and the
 * properties Data tab, so availability and sampling can never disagree:
 * explicit `sourceElementId` first (searched across every video track —
 * overlay included, since the element the user picked is authoritative),
 * else the covering video on any non-hidden video track (later start
 * wins on overlap).
 */

function visibleVideos(tracks: readonly TimelineTrack[]): VideoElement[] {
	const videos: VideoElement[] = [];
	for (const track of tracks) {
		if (track.type !== "video" || track.hidden) continue;
		for (const element of track.elements) {
			if (element.type === "video" && !element.hidden) {
				videos.push(element);
			}
		}
	}
	return videos;
}

export function findExplicitAnchorVideo({
	tracks,
	sourceElementId,
}: {
	tracks: readonly TimelineTrack[];
	sourceElementId: string;
}): VideoElement | undefined {
	return visibleVideos(tracks).find((video) => video.id === sourceElementId);
}

export function findCoveringAnchorVideo({
	tracks,
	startTime,
}: {
	tracks: readonly TimelineTrack[];
	startTime: number;
}): VideoElement | undefined {
	let found: VideoElement | undefined;
	for (const video of visibleVideos(tracks)) {
		const start = Number(video.startTime);
		const end = start + Number(video.duration);
		if (startTime >= start && startTime < end) {
			if (!found || start > Number(found.startTime)) {
				found = video;
			}
		}
	}
	return found;
}
