import type { TransitionDefinition } from "../types";

export const zoomRightWipeTransitionDefinition: TransitionDefinition = {
	type: "transition-zoom-right-wipe",
	name: "Zoom Right Wipe",
	category: "gl-transitions",
	keywords: ["zoom", "right", "wipe"],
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
		shader: "transition-zoom-right-wipe",
		buildUniforms: ({ transitionParams }) => ({
			zoom_quickness: transitionParams.zoom_quickness as number,
		}),
	},
};
