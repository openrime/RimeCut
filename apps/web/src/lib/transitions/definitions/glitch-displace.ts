import type { TransitionDefinition } from "../types";

export const glitchDisplaceTransitionDefinition: TransitionDefinition = {
	type: "transition-glitch-displace",
	name: "Glitch Displace",
	category: "gl-transitions",
	keywords: ["glitch", "displace"],
	params: [],
	renderer: {
		shader: "transition-glitch-displace",
	},
};
