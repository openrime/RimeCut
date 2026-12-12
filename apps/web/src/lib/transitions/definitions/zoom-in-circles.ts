import type { TransitionDefinition } from "../types";

export const zoomInCirclesTransitionDefinition: TransitionDefinition = {
	type: "transition-zoom-in-circles",
	name: "Zoom In Circles",
	category: "gl-transitions",
	keywords: ["zoom", "circles"],
	params: [],
	renderer: {
		shader: "transition-zoom-in-circles",
	},
};
