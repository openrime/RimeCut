import type { AgentSkill } from "rimeagent";

export const transitionsSkill: AgentSkill = {
	id: "transitions",
	name: "Transition Effects",
	description:
		"Knowledge for adding, replacing, and tuning transitions between clips",
	toolRefs: [
		"list_transitions",
		"add_transition",
		"remove_transition",
		"set_transition_duration",
	],
	promptLayers: [
		{
			id: "skill-transitions",
			priority: 35,
			content: `## Transition Skill
- Both elements MUST be on the same video track and adjacent (no gap)
- Only one transition per cut point; remove_transition first if replacing
- Duration range: 0.3-2.0s typical; default 1.0s
- Type supports fuzzy matching: display name, type key, or keyword
- Scene change → Fade Black (1.0-1.5s) | Continuous action → Cross Dissolve (0.5-1.0s) | Energy → Burn/Glitch (0.3-0.5s)
- Always call list_transitions() first if unsure about available types`,
		},
	],
};
