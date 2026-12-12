import type { TransitionDefinition } from "../types";

export const circleOpenTransitionDefinition: TransitionDefinition = {
	type: "transition-circle-open",
	name: "Circle Open",
	category: "wipe",
	keywords: ["circle", "iris", "open", "radial"],
	params: [
		{
			key: "smoothness",
			label: "Smoothness",
			type: "number",
			default: 0.3,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-circle-open",
		buildUniforms: ({ transitionParams }) => ({
			smoothness: transitionParams.smoothness as number,
		}),
	},
};
