import type { TransitionDefinition } from "../types";

export const heartTransitionDefinition: TransitionDefinition = {
	type: "transition-heart",
	name: "Heart",
	category: "gl-transitions",
	keywords: ["heart"],
	params: [],
	renderer: {
		shader: "transition-heart",
	},
};
