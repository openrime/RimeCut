import type { AgentSkill } from "rimeagent";

export const timelineManagementSkill: AgentSkill = {
	id: "timeline-management",
	name: "Timeline & Track Management",
	description:
		"Knowledge for timeline state inspection, track management, and playhead control",
	toolRefs: [
		"get_timeline",
		"seek",
		"add_track",
		"add_video",
		"list_media",
		"update_element",
	],
	promptLayers: [
		{
			id: "skill-timeline-management",
			priority: 35,
			content: `## Timeline Management Skill
- Call get_timeline before modifications to confirm current state (silently — do not tell the user you are doing this)
- If the timeline is empty (0 elements), proceed directly with the user's request — do not suggest adding media first
- Track types: Main (one, video), Overlay[N] (text/video/image), Audio[N]
- Time is always in seconds — system converts to ticks internally (120,000 ticks/sec)
- Elements can be referenced by: full ID, 8-char prefix, name, or index
- After any split/delete/move, call get_timeline again to refresh state
- Use add_track("overlay") for video/text overlays, add_track("audio") for audio`,
		},
	],
};
