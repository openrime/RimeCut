import type { TransitionDefinition } from "../types";

export const leftRightTransitionDefinition: TransitionDefinition = {
	type: "transition-left-right",
	name: "Left Right",
	category: "gl-transitions",
	keywords: ["left", "right"],
	params: [],
	renderer: {
		shader: "transition-left-right",
	},
};
