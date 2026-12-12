import type { TransitionDefinition } from "../types";

export const crosswarpTransitionDefinition: TransitionDefinition = {
	type: "transition-crosswarp",
	name: "Crosswarp",
	category: "gl-transitions",
	keywords: ["crosswarp"],
	params: [],
	renderer: {
		shader: "transition-crosswarp",
	},
};
