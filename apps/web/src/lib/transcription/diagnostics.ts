import type { DiagnosticsManager } from "@/core/managers/diagnostics-manager";
import { getT } from "@/lib/i18n";
import { timelineHasAudio } from "@/lib/media/audio";

export const TRANSCRIPTION_DIAGNOSTICS_SCOPE = "transcription";
export const TRANSCRIPTION_NO_AUDIO_DIAGNOSTIC_ID = "transcription.no_audio";

export function registerTranscriptionDiagnostics({
	diagnostics,
}: {
	diagnostics: DiagnosticsManager;
}): void {
	diagnostics.register({
		id: TRANSCRIPTION_NO_AUDIO_DIAGNOSTIC_ID,
		scope: TRANSCRIPTION_DIAGNOSTICS_SCOPE,
		severity: "caution",
		get message() {
			return getT()("editor.panels.assets.captions.no_audio_detected");
		},
		check: (editor) => {
			const scene = editor.scenes.getActiveSceneOrNull();
			if (!scene) return false;
			return !timelineHasAudio({
				tracks: scene.tracks,
				mediaAssets: editor.media.getAssets(),
			});
		},
	});
}
