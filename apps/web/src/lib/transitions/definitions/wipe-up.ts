import type { TransitionDefinition } from "../types";

export const wipeUpTransitionDefinition: TransitionDefinition = {
	type: "transition-wipe-up",
	name: "Wipe Up",
	category: "gl-transitions",
	keywords: ["wipe"],
	params: [],
	renderer: {
		shader: "transition-wipe-up",
	},
};
