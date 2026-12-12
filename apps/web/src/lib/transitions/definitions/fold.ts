import type { TransitionDefinition } from "../types";

export const foldTransitionDefinition: TransitionDefinition = {
	type: "transition-fold",
	name: "Fold",
	category: "gl-transitions",
	keywords: ["fold"],
	params: [],
	renderer: {
		shader: "transition-fold",
	},
};
