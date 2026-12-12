import type { TransitionDefinition } from "../types";

export const crazyParametricFunTransitionDefinition: TransitionDefinition = {
	type: "transition-crazy-parametric-fun",
	name: "Crazy Parametric Fun",
	category: "gl-transitions",
	keywords: ["crazy", "parametric", "fun"],
	params: [
		{
			key: "a",
			label: "a",
			type: "number",
			default: 4.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "amplitude",
			label: "amplitude",
			type: "number",
			default: 120.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "b",
			label: "b",
			type: "number",
			default: 1.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "smoothness",
			label: "smoothness",
			type: "number",
			default: 0.1,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-crazy-parametric-fun",
		buildUniforms: ({ transitionParams }) => ({
			a: transitionParams.a as number,
			amplitude: transitionParams.amplitude as number,
			b: transitionParams.b as number,
			smoothness: transitionParams.smoothness as number,
		}),
	},
};
