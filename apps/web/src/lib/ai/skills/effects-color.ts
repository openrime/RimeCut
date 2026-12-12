import type { AgentSkill } from "rimeagent";

export const effectsColorSkill: AgentSkill = {
	id: "effects-color",
	name: "Effects & Color Grading",
	description: "Knowledge for applying effects, LUTs, and color grading",
	toolRefs: [
		"list_effects",
		"add_effect",
		"list_luts",
		"add_lut",
		"add_element_effect",
	],
	promptLayers: [
		{
			id: "skill-effects-color",
			priority: 35,
			content: `## Effects & Color Skill
- Always call list_effects/list_luts first — IDs are not guessable
- Effects are standalone overlay elements; LUTs apply to specific elements
- add_effect default duration is 5s, placed at playhead if startTime omitted
- LUT categories: apple, bw, color, fujifilm, picturefx, pixelmator
- Use list_luts({ category }) to filter by category`,
		},
	],
};
