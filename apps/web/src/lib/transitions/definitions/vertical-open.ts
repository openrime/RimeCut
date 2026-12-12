import type { TransitionDefinition } from "../types";

export const verticalOpenTransitionDefinition: TransitionDefinition = {
	type: "transition-vertical-open",
	name: "Vertical Open",
	category: "gl-transitions",
	keywords: ["vertical", "open"],
	params: [],
	renderer: {
		shader: "transition-vertical-open",
	},
};
