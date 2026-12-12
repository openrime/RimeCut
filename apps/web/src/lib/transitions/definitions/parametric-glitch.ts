import type { TransitionDefinition } from "../types";

export const parametricGlitchTransitionDefinition: TransitionDefinition = {
	type: "transition-parametric-glitch",
	name: "Parametric Glitch",
	category: "gl-transitions",
	keywords: ["parametric", "glitch"],
	params: [
		{
			key: "ampx",
			label: "ampx",
			type: "number",
			default: 1.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "ampy",
			label: "ampy",
			type: "number",
			default: 1.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-parametric-glitch",
		buildUniforms: ({ transitionParams }) => ({
			ampx: transitionParams.ampx as number,
			ampy: transitionParams.ampy as number,
		}),
	},
};
