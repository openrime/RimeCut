import type { TransitionDefinition } from "../types";

export const wipeDownTransitionDefinition: TransitionDefinition = {
	type: "transition-wipe-down",
	name: "Wipe Down",
	category: "gl-transitions",
	keywords: ["wipe", "down"],
	params: [],
	renderer: {
		shader: "transition-wipe-down",
	},
};
