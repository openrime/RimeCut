import type { TransitionDefinition } from "../types";

export const wipeLeftTransitionDefinition: TransitionDefinition = {
	type: "transition-wipe-left",
	name: "Wipe Left",
	category: "wipe",
	keywords: ["wipe", "left", "slide"],
	params: [],
	renderer: {
		shader: "transition-wipe-left",
	},
};
