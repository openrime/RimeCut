import type { TransitionDefinition } from "../types";

export const verticalCloseTransitionDefinition: TransitionDefinition = {
	type: "transition-vertical-close",
	name: "Vertical Close",
	category: "gl-transitions",
	keywords: ["vertical", "close"],
	params: [],
	renderer: {
		shader: "transition-vertical-close",
	},
};
