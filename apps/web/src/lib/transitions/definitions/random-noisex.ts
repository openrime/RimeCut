import type { TransitionDefinition } from "../types";

export const randomNoisexTransitionDefinition: TransitionDefinition = {
	type: "transition-random-noisex",
	name: "Random Noisex",
	category: "gl-transitions",
	keywords: ["random", "noisex"],
	params: [],
	renderer: {
		shader: "transition-random-noisex",
	},
};
