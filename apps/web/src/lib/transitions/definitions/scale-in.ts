import type { TransitionDefinition } from "../types";

export const scaleInTransitionDefinition: TransitionDefinition = {
	type: "transition-scale-in",
	name: "Scale In",
	category: "gl-transitions",
	keywords: ["scale"],
	params: [],
	renderer: {
		shader: "transition-scale-in",
	},
};
