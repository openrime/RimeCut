import type { TransitionDefinition } from "../types";

export const horizontalOpenTransitionDefinition: TransitionDefinition = {
	type: "transition-horizontal-open",
	name: "Horizontal Open",
	category: "gl-transitions",
	keywords: ["horizontal", "open"],
	params: [],
	renderer: {
		shader: "transition-horizontal-open",
	},
};
