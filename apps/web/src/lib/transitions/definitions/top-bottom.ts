import type { TransitionDefinition } from "../types";

export const topBottomTransitionDefinition: TransitionDefinition = {
	type: "transition-top-bottom",
	name: "Top Bottom",
	category: "gl-transitions",
	keywords: ["top", "bottom"],
	params: [],
	renderer: {
		shader: "transition-top-bottom",
	},
};
