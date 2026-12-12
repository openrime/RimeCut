import type { TransitionDefinition } from "../types";

export const cannabisleafTransitionDefinition: TransitionDefinition = {
	type: "transition-cannabisleaf",
	name: "Cannabisleaf",
	category: "gl-transitions",
	keywords: ["cannabisleaf"],
	params: [],
	renderer: {
		shader: "transition-cannabisleaf",
	},
};
