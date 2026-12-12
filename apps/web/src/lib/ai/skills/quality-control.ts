import type { AgentSkill } from "rimeagent";

export const qualityControlSkill: AgentSkill = {
	id: "quality-control",
	name: "Quality Control & Review",
	description:
		"Knowledge for pre-export QC checklist, technical validation, and common delivery pitfalls",
	promptLayers: [
		{
			id: "skill-quality-control",
			priority: 35,
			content: `## Quality Control Skill
- Pre-export checklist: no flash frames, no sync drift, no typos, no audio pops, consistent color
- Flash frames: 1-2 frame black gaps between cuts — fix by closing gaps with move_element
- Audio pops at cut points: add short cross-fades via volume keyframes (0.05s)
- Always switch from proxy to full-resolution before final export
- Verify aspect ratio matches target platform (16:9 vs 9:16)
- Audio levels must be within LUFS range: -14 for YouTube, -23 for TV, -27 for Netflix
- True Peak never exceeds -1.0 dB
- Watch final render on a different device/monitor/phone to catch issues
- Check first and last frames for stray content
- Don't leave muted reference tracks or guide clips in the timeline
- File naming: ProjectName_V01_FINAL_YYYYMMDD
- Common pitfalls: wrong frame rate export, forgotten proxy mode, missing audio from muted track`,
		},
	],
};
