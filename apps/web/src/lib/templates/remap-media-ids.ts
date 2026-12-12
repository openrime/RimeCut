import type { TScene, TimelineElement } from "@/lib/timeline/types";

/**
 * Rewrite `mediaId` references in-place after template assets were imported
 * into a project (each import mints fresh media asset ids). Scans every track
 * (main/overlay/audio) and recurses into nested `template-clip` scenes;
 * references absent from `idMap` are left untouched.
 */
export function remapTemplateMediaIds(
	scene: TScene,
	idMap: Map<string, string>,
): void {
	const remapScene = (target: TScene) => {
		for (const track of [
			target.tracks.main,
			...target.tracks.overlay,
			...target.tracks.audio,
		]) {
			for (const element of track.elements) {
				if (element.type === "template-clip") {
					remapScene(element.templateScene);
					continue;
				}

				const ref = mediaIdOf(element);
				if (!ref) continue;
				const mapped = idMap.get(ref.value);
				if (mapped) ref.set(mapped);
			}
		}
	};

	remapScene(scene);
}

type MediaIdRef = { value: string; set: (next: string) => void } | null;

function mediaIdOf(element: TimelineElement): MediaIdRef {
	if (element.type === "video" || element.type === "image") {
		return {
			value: element.mediaId,
			set: (next) => {
				element.mediaId = next;
			},
		};
	}
	if (element.type === "audio") {
		if (element.sourceType !== "upload") return null;
		return {
			value: element.mediaId,
			set: (next) => {
				element.mediaId = next;
			},
		};
	}
	return null;
}
