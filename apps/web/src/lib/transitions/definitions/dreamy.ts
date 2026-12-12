import type { TransitionDefinition } from "../types";

export const dreamyTransitionDefinition: TransitionDefinition = {
	type: "transition-dreamy",
	name: "Dreamy",
	category: "gl-transitions",
	keywords: ["dreamy"],
	params: [],
	renderer: {
		shader: "transition-dreamy",
	},
};
