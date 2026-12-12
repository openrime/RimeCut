import type { TransitionDefinition } from "../types";

export const simpleZoomTransitionDefinition: TransitionDefinition = {
	type: "transition-simple-zoom",
	name: "Simple Zoom",
	category: "gl-transitions",
	keywords: ["simple", "zoom"],
	params: [
		{
			key: "zoom_quickness",
			label: "zoom_quickness",
			type: "number",
			default: 0.8,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-simple-zoom",
		buildUniforms: ({ transitionParams }) => ({
			zoom_quickness: transitionParams.zoom_quickness as number,
		}),
	},
};
