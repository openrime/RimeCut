import type { TransitionDefinition } from "../types";

export const zoomLeftWipeTransitionDefinition: TransitionDefinition = {
	type: "transition-zoom-left-wipe",
	name: "Zoom Left Wipe",
	category: "gl-transitions",
	keywords: ["zoom", "left", "wipe"],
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
		shader: "transition-zoom-left-wipe",
		buildUniforms: ({ transitionParams }) => ({
			zoom_quickness: transitionParams.zoom_quickness as number,
		}),
	},
};
