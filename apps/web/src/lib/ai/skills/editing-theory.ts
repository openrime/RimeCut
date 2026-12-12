import type { AgentSkill } from "rimeagent";

export const editingTheorySkill: AgentSkill = {
	id: "editing-theory",
	name: "Editing Theory & Techniques",
	description:
		"Knowledge for professional editing techniques including J/L cuts, match cuts, pacing theory, and montage",
	promptLayers: [
		{
			id: "skill-editing-theory",
			priority: 35,
			content: `## Editing Theory Skill
- Murch's Rule of Six: Emotion 51% > Story 23% > Rhythm 10% > Eye Trace 7% > 2D Plane 5% > 3D Space 4%
- J-Cut: next scene's AUDIO enters 1-2s before its video — prepares the viewer
- L-Cut: previous scene's AUDIO continues 1-2s over the new video — carries emotion forward
- Match Cut: visual/audio similarity between exit and entry frames for seamless transition
- Jump Cut: time skip in same shot — modern use for energy in vlogs/music videos
- Cutting on Action: split mid-movement to make the edit invisible
- 180-degree rule: keep camera on one side of action axis to avoid disorientation
- Kuleshov Effect: juxtaposing shots creates new meaning ([Face]+[Food]=Hunger)
- Music sync: cutting 2-3 frames off-beat feels more organic than always on-beat
- Eye Trace: viewer's focal point should carry smoothly between cuts
- Pacing compression: skip boring moments; Expansion: show key moments from multiple angles`,
		},
	],
};
