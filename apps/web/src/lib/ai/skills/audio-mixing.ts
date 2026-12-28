import type { AgentSkill } from "rimeagent";

export const audioMixingSkill: AgentSkill = {
	id: "audio-mixing",
	name: "Audio Editing & Mixing",
	description:
		"Knowledge for audio placement, volume control, mixing levels, and " +
		"searching Freesound.org for sound effects, ambience, and music.",
	toolRefs: [
		"add_audio",
		"set_element_volume",
		"search_sound_effects",
		"add_sound_to_timeline",
	],
	promptLayers: [
		{
			id: "skill-audio-mixing",
			priority: 35,
			content: `## Audio Mixing Skill
- Audio elements can ONLY go on Audio tracks
- Volume uses decibels (-60 to +20 dB), including keyframes. 0 dB is unity, not silence. Start voice near 0 dB and BGM under voice around -16 to -10 dB; adjust to the source. Use params.muted for silence.
- Use keyframes for fade in/out — no built-in fade parameter
- Music fade-in: 1-2s, fade-out: 2-3s
- Always lower BGM when voice is present

## Sound Library (Freesound.org)
- To fetch sound effects, ambience, or music loops that aren't in the project media library, use \`search_sound_effects\` then \`add_sound_to_timeline\`.
- Requires the user's BYOK Freesound API key (Sounds panel → gear icon). If \`search_sound_effects\` returns "Freesound API key is not set", stop and ask the user to configure it — don't retry.
- Search flow:
  1. Call \`search_sound_effects\` with a natural-language \`query\` (e.g. "distant thunder", "sci-fi UI beep"). Adjust \`maxResults\` (default 10, max 30) to widen/narrow.
  2. Pick the best-fitting result by name/duration/tags — read the id in \`[brackets]\` from each line.
  3. Call \`add_sound_to_timeline\` with the \`soundId\`. Optionally pass \`startTime\` in seconds; otherwise inserts at the current playhead on an auto-picked audio track.
- Every Freesound clip has a license (\`Attribution\`, \`Creative Commons 0\`, etc.). The result message tells you the uploader; surface attribution to the user when the license requires it.
- Preview URLs are ~30s Freesound previews, not the full high-quality file. That's what plays and what gets inserted — good enough for editing decisions, not final delivery.
- Inserted sounds are materialized as project media assets (visible in the Assets tab), so \`list_media\` will show them on subsequent turns without another Freesound search — check there before re-searching for a clip you already added.`,
		},
	],
};
