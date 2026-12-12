import type { TransitionDefinition } from "../types";

export const hsVfadeTransitionDefinition: TransitionDefinition = {
	type: "transition-hs-vfade",
	name: "Hs Vfade",
	category: "gl-transitions",
	keywords: ["vfade"],
	params: [],
	renderer: {
		shader: "transition-hs-vfade",
	},
};
