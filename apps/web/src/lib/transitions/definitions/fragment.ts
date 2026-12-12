import type { TransitionDefinition } from "../types";

export const fragmentTransitionDefinition: TransitionDefinition = {
	type: "transition-fragment",
	name: "Fragment",
	category: "gl-transitions",
	keywords: ["fragment"],
	params: [],
	renderer: {
		shader: "transition-fragment",
	},
};
