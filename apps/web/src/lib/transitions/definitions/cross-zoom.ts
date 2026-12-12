import type { TransitionDefinition } from "../types";

export const crossZoomTransitionDefinition: TransitionDefinition = {
	type: "transition-cross-zoom",
	name: "Cross Zoom",
	category: "zoom",
	keywords: ["zoom", "cross", "punch"],
	params: [
		{
			key: "strength",
			label: "Strength",
			type: "number",
			default: 0.4,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-cross-zoom",
		buildUniforms: ({ transitionParams }) => ({
			strength: transitionParams.strength as number,
		}),
	},
};
