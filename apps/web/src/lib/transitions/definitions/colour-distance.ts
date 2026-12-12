import type { TransitionDefinition } from "../types";

export const colourDistanceTransitionDefinition: TransitionDefinition = {
	type: "transition-colour-distance",
	name: "Colour Distance",
	category: "gl-transitions",
	keywords: ["colour", "distance"],
	params: [
		{
			key: "power",
			label: "power",
			type: "number",
			default: 5.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-colour-distance",
		buildUniforms: ({ transitionParams }) => ({
			power: transitionParams.power as number,
		}),
	},
};
