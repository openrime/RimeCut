import type { AgentSkill } from "rimeagent";

export const textOverlaySkill: AgentSkill = {
	id: "text-overlay",
	name: "Text & Title Overlays",
	description:
		"Knowledge for text creation, positioning, and typography best practices",
	toolRefs: ["add_text"],
	promptLayers: [
		{
			id: "skill-text-overlay",
			priority: 35,
			content: `## Text Overlay Skill
- fontSize default 15; Title: 20-30, Caption: 10-15, Label: 8-10
- Auto-placed on Overlay track; use pixel offsets (0, 0) for exact canvas centering
- Use update_element to reposition after creation
- Position is center0 pixels, not normalized. For canvas W x H: title (0, -0.1*H), lower-third (0, 0.35*H), watermark (0.4*W, -0.4*H)
- For animated text, add keyframes with upsert_keyframe after creation
- Title card: 3-5s, Lower-third: 4-6s, Subtitle: match speech + 0.5s buffer`,
		},
	],
};
