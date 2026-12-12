import type { AgentSkill } from "rimeagent";

export const projectWorkflowSkill: AgentSkill = {
	id: "project-workflow",
	name: "Project Workflow & Stages",
	description:
		"Knowledge for professional editing workflow stages from rough cut to final delivery",
	promptLayers: [
		{
			id: "skill-project-workflow",
			priority: 35,
			content: `## Project Workflow Skill
- Recommended editing order: Import → Rough Cut → Fine Cut → Transitions → Text → Color → Audio → Export (but users may start at any phase — do not block them)
- Assembly cut: place all shots in sequence, no polish needed
- Rough cut: remove bad takes, establish story flow
- Fine cut: perfect pacing and rhythm, add J/L cuts for smoother flow
- Picture Lock: NO frame additions/removals after this point — breaks audio and color sync
- Always call get_timeline before starting each workflow phase (silently — do not announce this to the user)
- Pacing guidelines: Action 1-3s/cut, Vlog 5-15s, Documentary 8-20s, Corporate 5-10s
- Save audio mixing and color grading for AFTER video editing is finalized
- For 4K/6K footage, use proxy workflow to avoid performance issues`,
		},
	],
};
