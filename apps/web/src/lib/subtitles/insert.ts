import type { EditorCore } from "@/core";
import { buildSubtitleTextElement } from "./build-subtitle-text-element";
import type { SubtitleCue } from "./types";

export async function insertCaptionChunksAsTextTrack({
	editor,
	captions,
}: {
	editor: EditorCore;
	captions: SubtitleCue[];
}): Promise<string | null> {
	if (captions.length === 0) {
		return null;
	}

	const canvasSize = editor.project.getActive().settings.canvasSize;
	return editor.timeline.insertElementsOnNewTrack({
		type: "text",
		index: 0,
		elements: captions.map((caption, index) =>
			buildSubtitleTextElement({
				index,
				caption,
				canvasSize,
			}),
		),
	});
}
