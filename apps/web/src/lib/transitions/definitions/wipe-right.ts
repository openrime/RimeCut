import type { TransitionDefinition } from "../types";

export const wipeRightTransitionDefinition: TransitionDefinition = {
	type: "transition-wipe-right",
	name: "Wipe Right",
	category: "gl-transitions",
	keywords: ["wipe", "right"],
	params: [],
	renderer: {
		shader: "transition-wipe-right",
	},
};
