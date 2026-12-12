import type { TransitionDefinition } from "../types";

export const zoomInOutTransitionDefinition: TransitionDefinition = {
	type: "transition-zoom-in-out",
	name: "Zoom In Out",
	category: "gl-transitions",
	keywords: ["zoom", "out"],
	params: [],
	renderer: {
		shader: "transition-zoom-in-out",
	},
};
