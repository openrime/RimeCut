import type { TransitionDefinition } from "../types";

export const simpleFlipTransitionDefinition: TransitionDefinition = {
	type: "transition-simple-flip",
	name: "Simple Flip",
	category: "gl-transitions",
	keywords: ["simple", "flip"],
	params: [],
	renderer: {
		shader: "transition-simple-flip",
	},
};
