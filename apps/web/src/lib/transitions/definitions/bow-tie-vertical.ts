import type { TransitionDefinition } from "../types";

export const bowTieVerticalTransitionDefinition: TransitionDefinition = {
	type: "transition-bow-tie-vertical",
	name: "Bow Tie Vertical",
	category: "gl-transitions",
	keywords: ["bow", "tie", "vertical"],
	params: [],
	renderer: {
		shader: "transition-bow-tie-vertical",
	},
};
