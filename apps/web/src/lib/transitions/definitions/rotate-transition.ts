import type { TransitionDefinition } from "../types";

export const rotateTransitionTransitionDefinition: TransitionDefinition = {
	type: "transition-rotate-transition",
	name: "Rotate Transition",
	category: "gl-transitions",
	keywords: ["rotate", "transition"],
	params: [],
	renderer: {
		shader: "transition-rotate-transition",
	},
};
