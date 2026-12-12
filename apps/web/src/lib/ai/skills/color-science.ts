import type { AgentSkill } from "rimeagent";

export const colorScienceSkill: AgentSkill = {
	id: "color-science",
	name: "Color Science & Grading",
	description:
		"Knowledge for color science fundamentals, grading theory, color spaces, and scope usage",
	promptLayers: [
		{
			id: "skill-color-science",
			priority: 35,
			content: `## Color Science Skill
- CST (Color Space Transform): mathematical, preserves data and dynamic range
- LUT: fixed mask — can permanently clip highlights/shadows if exposure is off
- ACES: universal standard for matching cameras (Sony, RED, Arri) via IDT/ODT
- DaVinci node order: Noise Reduction → Exposure/WB → CST → Shot Match → Look Dev → Film Grain
- Waveform: 0-100 IRE range; above 100 = clipped highlights, below 0 = crushed blacks
- Vectorscope: skin tones fall on the skin tone line regardless of ethnicity
- Parade: shows RGB channels separately — best tool for white balance
- 8-bit = 16.7M colors (can band); 10-bit = 1.07B colors (professional grading)
- Chroma subsampling: 4:2:2 or higher needed for green screen/keying work
- Always grade AFTER picture lock — frame changes break color consistency
- Always call list_luts() first — LUT IDs are not guessable
- LUT categories: apple, bw, color, fujifilm, picturefx, pixelmator`,
		},
	],
};
