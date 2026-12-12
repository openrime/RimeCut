import type { AgentSkill } from "rimeagent";

export const clipEditingSkill: AgentSkill = {
	id: "clip-editing",
	name: "Clip Editing & Arrangement",
	description:
		"Knowledge for splitting, trimming, moving, and speed-adjusting clips",
	toolRefs: [
		"split_element",
		"trim_element",
		"move_element",
		"set_speed",
		"delete_elements",
		"duplicate_elements",
	],
	promptLayers: [
		{
			id: "skill-clip-editing",
			priority: 35,
			content: `## Clip Editing Skill
- After split_element, the original gets trimmed and a NEW element is created with a NEW ID
- ALWAYS call get_timeline after split to get the new element IDs before any further operations
- trim_element's trimStart/trimEnd are relative to media source, not timeline position
- move_element to wrong track type fails — video→Main/Overlay, audio→Audio
- set_speed changes visible duration proportionally (2x speed = half duration)
- On overlap error, check response for suggestedStartTime and use it directly`,
		},
	],
};
