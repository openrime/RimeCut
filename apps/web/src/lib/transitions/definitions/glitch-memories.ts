import type { TransitionDefinition } from "../types";

export const glitchMemoriesTransitionDefinition: TransitionDefinition = {
	type: "transition-glitch-memories",
	name: "Glitch Memories",
	category: "gl-transitions",
	keywords: ["glitch", "memories"],
	params: [],
	renderer: {
		shader: "transition-glitch-memories",
	},
};
