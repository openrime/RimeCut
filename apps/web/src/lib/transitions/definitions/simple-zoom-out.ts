import type { TransitionDefinition } from "../types";

export const simpleZoomOutTransitionDefinition: TransitionDefinition = {
	type: "transition-simple-zoom-out",
	name: "Simple Zoom Out",
	category: "gl-transitions",
	keywords: ["simple", "zoom", "out"],
	params: [
		{
			key: "fade",
			label: "fade",
			type: "number",
			default: 1.0,
			min: 0,
			max: 1,
			step: 1,
		},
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
		shader: "transition-simple-zoom-out",
		buildUniforms: ({ transitionParams }) => ({
			fade: transitionParams.fade as number,
			zoom_quickness: transitionParams.zoom_quickness as number,
		}),
	},
};
