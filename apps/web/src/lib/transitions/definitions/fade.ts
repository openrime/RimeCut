import type { TransitionDefinition } from "../types";

export const fadeTransitionDefinition: TransitionDefinition = {
	type: "transition-fade",
	name: "Fade",
	category: "fade",
	keywords: ["fade", "dissolve", "crossfade"],
	params: [],
	renderer: {
		shader: "transition-fade",
	},
};
