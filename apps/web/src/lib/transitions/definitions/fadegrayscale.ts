import type { TransitionDefinition } from "../types";

export const fadegrayscaleTransitionDefinition: TransitionDefinition = {
	type: "transition-fadegrayscale",
	name: "Fadegrayscale",
	category: "gl-transitions",
	keywords: ["fadegrayscale"],
	params: [
		{
			key: "intensity",
			label: "intensity",
			type: "number",
			default: 0.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-fadegrayscale",
		buildUniforms: ({ transitionParams }) => ({
			intensity: transitionParams.intensity as number,
		}),
	},
};
