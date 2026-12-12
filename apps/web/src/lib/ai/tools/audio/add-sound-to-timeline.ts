import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import { useFreesoundSettingsStore } from "@/stores/freesound-settings-store";
import { useSoundsStore } from "@/stores/sounds-store";
import {
	FreesoundApiKeyMissingError,
	getFreesoundSound,
} from "@/lib/sounds/freesound";
import {
	insertFreesoundIntoTimeline,
	SoundAlreadyDownloadingError,
} from "@/lib/sounds/insert";
import type { SoundEffect } from "@/lib/sounds/types";

/** Look up a sound in the SoundsStore caches before hitting the network. */
function findCachedSound(soundId: number): SoundEffect | null {
	const { searchResults, topSoundEffects } = useSoundsStore.getState();
	const inSearch = searchResults.find((s) => s.id === soundId);
	if (inSearch) return inSearch;
	const inTop = topSoundEffects.find((s) => s.id === soundId);
	if (inTop) return inTop;
	return null;
}

/**
 * `add_sound_to_timeline` — download a Freesound preview and place it on
 * an audio track at the current playhead (or an explicit `startTime`).
 *
 * Preferred flow:
 *   1) `search_sound_effects("thunder")` → agent picks an id
 *   2) `add_sound_to_timeline({ soundId })`
 *
 * If the id isn't in the SoundsStore caches (fresh session, agent invented
 * an id), we fall back to a per-id GET on `apiv2/sounds/<id>/`.
 */
export function createAddSoundToTimelineTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_sound_to_timeline",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Download a Freesound sound (identified by its Freesound numeric id) " +
			"and insert it as a library-audio element on an audio track at the " +
			"current playhead (or an explicit startTime in seconds). Uses the " +
			"user's BYOK Freesound key. Undoable via the standard command stack.",
		parameters: {
			type: "object",
			properties: {
				soundId: {
					type: "number",
					description:
						"Freesound numeric id. Get one from a prior search_sound_effects call.",
				},
				startTime: {
					type: "number",
					description:
						"Insertion time on the timeline in seconds. Defaults to the current playhead.",
				},
			},
			required: ["soundId"],
		},
		async execute(args) {
			const rawId = args.soundId;
			const soundId =
				typeof rawId === "number"
					? rawId
					: typeof rawId === "string"
						? Number.parseInt(rawId, 10)
						: Number.NaN;
			if (!Number.isFinite(soundId) || soundId <= 0) {
				return {
					success: false,
					message: `Invalid soundId: ${JSON.stringify(rawId)}. Expect the Freesound numeric id (e.g. 12345) from a search_sound_effects result.`,
				};
			}

			const apiKey = useFreesoundSettingsStore.getState().apiKey;
			if (!apiKey.trim()) {
				return {
					success: false,
					message:
						"Freesound API key is not set. Ask the user to open the Sounds panel and paste a key from https://freesound.org/apiv2/apply/ into the gear-icon popover.",
				};
			}

			let sound: SoundEffect | null = findCachedSound(soundId);
			try {
				if (!sound) {
					sound = await getFreesoundSound({ apiKey, soundId });
				}
			} catch (err) {
				if (err instanceof FreesoundApiKeyMissingError) {
					return { success: false, message: err.message };
				}
				return {
					success: false,
					message:
						err instanceof Error
							? err.message
							: `Failed to look up Freesound id ${soundId}.`,
				};
			}

			if (!sound.previewUrl) {
				return {
					success: false,
					message: `Freesound id ${soundId} ("${sound.name}") has no preview URL. Pick another result.`,
				};
			}

			const rawStart = args.startTime;
			const startTimeSeconds =
				typeof rawStart === "number" && Number.isFinite(rawStart)
					? rawStart
					: undefined;

			try {
				const result = await insertFreesoundIntoTimeline({
					editor: ctx.editor(),
					sound,
					startTimeSeconds,
				});
				const originClause = result.reusedExistingAsset
					? "Reused the existing Assets entry (no re-download)"
					: `Downloaded and saved as Assets entry "${result.name}"`;
				return {
					success: true,
					undoable: true,
					message:
						`Added "${result.name}" (Freesound #${soundId}) at ${result.startTimeSeconds.toFixed(2)}s, ` +
						`duration ${result.durationSeconds.toFixed(1)}s. ${originClause}. ` +
						`Remember to credit "${sound.username}" per the "${sound.license}" license.`,
					data: {
						soundId,
						name: result.name,
						mediaId: result.mediaId,
						reusedExistingAsset: result.reusedExistingAsset,
						startTimeSeconds: result.startTimeSeconds,
						durationSeconds: result.durationSeconds,
						license: sound.license,
						attributionUsername: sound.username,
					},
				};
			} catch (err) {
				if (err instanceof SoundAlreadyDownloadingError) {
					return {
						success: false,
						message: `Sound #${soundId} is already being downloaded — wait for it to finish before retrying.`,
					};
				}
				return {
					success: false,
					message:
						err instanceof Error
							? err.message
							: `Failed to insert Freesound #${soundId} into the timeline.`,
				};
			}
		},
	};
}
