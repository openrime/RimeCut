import type { TransitionDefinition } from "../types";

export const radialTransitionDefinition: TransitionDefinition = {
	type: "transition-radial",
	name: "Radial",
	category: "gl-transitions",
	keywords: ["radial"],
	params: [
		{
			key: "smoothness",
			label: "smoothness",
			type: "number",
			default: 1.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-radial",
		buildUniforms: ({ transitionParams }) => ({
			smoothness: transitionParams.smoothness as number,
		}),
	},
};
