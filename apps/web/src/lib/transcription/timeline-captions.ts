import type { EditorCore } from "@/core";
import { extractTimelineAudio } from "@/lib/media/mediabunny";
import { decodeAudioToFloat32 } from "@/lib/media/audio";
import { DEFAULT_TRANSCRIPTION_SAMPLE_RATE } from "./audio";
import { transcriptionService } from "@/services/transcription/service";
import { buildCaptionChunks } from "./caption";
import type { TranscriptionLanguage, TranscriptionProgress } from "./types";

/** Shared UI/agent pipeline; computation never commits captions on its own. */
export async function transcribeTimelineCaptions({
	editor,
	language,
	signal,
	onProgress,
}: {
	editor: EditorCore;
	language: TranscriptionLanguage;
	signal?: AbortSignal;
	onProgress?: (progress: TranscriptionProgress) => void;
}) {
	const session = editor.getHeadlessSession(),
		scene = editor.scenes.getActiveScene();
	const requireCurrent = () => {
		signal?.throwIfAborted();
		if (
			editor.getHeadlessSession() !== session ||
			editor.scenes.getActiveSceneOrNull()?.id !== scene.id
		)
			throw new Error("Transcription project/scene changed.");
	};
	requireCurrent();
	const audioBlob = await extractTimelineAudio({
		tracks: scene.tracks,
		mediaAssets: editor.media.getAssets(),
		totalDuration: editor.timeline.getTotalDuration(),
	});
	requireCurrent();
	const { samples } = await decodeAudioToFloat32({
		audioBlob,
		sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
	});
	requireCurrent();
	const cancel = () => transcriptionService.cancel();
	signal?.addEventListener("abort", cancel, { once: true });
	try {
		const result = await transcriptionService.transcribe({
			audioData: samples,
			language,
			onProgress,
		});
		requireCurrent();
		const captions = buildCaptionChunks({ segments: result.segments });
		if (!captions.length)
			throw new Error("Transcription produced no captions.");
		return captions;
	} finally {
		signal?.removeEventListener("abort", cancel);
	}
}
