import type { TransitionDefinition } from "../types";

export const horizontalCloseTransitionDefinition: TransitionDefinition = {
	type: "transition-horizontal-close",
	name: "Horizontal Close",
	category: "gl-transitions",
	keywords: ["horizontal", "close"],
	params: [],
	renderer: {
		shader: "transition-horizontal-close",
	},
};
