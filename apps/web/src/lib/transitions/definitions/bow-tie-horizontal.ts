import type { TransitionDefinition } from "../types";

export const bowTieHorizontalTransitionDefinition: TransitionDefinition = {
	type: "transition-bow-tie-horizontal",
	name: "Bow Tie Horizontal",
	category: "gl-transitions",
	keywords: ["bow", "tie", "horizontal"],
	params: [],
	renderer: {
		shader: "transition-bow-tie-horizontal",
	},
};
