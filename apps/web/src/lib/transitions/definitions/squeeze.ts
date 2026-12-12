import type { TransitionDefinition } from "../types";

export const squeezeTransitionDefinition: TransitionDefinition = {
	type: "transition-squeeze",
	name: "Squeeze",
	category: "gl-transitions",
	keywords: ["squeeze"],
	params: [
		{
			key: "colorSeparation",
			label: "colorSeparation",
			type: "number",
			default: 0.04,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-squeeze",
		buildUniforms: ({ transitionParams }) => ({
			colorSeparation: transitionParams.colorSeparation as number,
		}),
	},
};
