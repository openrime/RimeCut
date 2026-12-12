import type { TransitionDefinition } from "../types";

export const swirlTransitionDefinition: TransitionDefinition = {
	type: "transition-swirl",
	name: "Swirl",
	category: "gl-transitions",
	keywords: ["swirl"],
	params: [],
	renderer: {
		shader: "transition-swirl",
	},
};
