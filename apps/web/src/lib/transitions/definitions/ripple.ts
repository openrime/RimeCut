import type { TransitionDefinition } from "../types";

export const rippleTransitionDefinition: TransitionDefinition = {
	type: "transition-ripple",
	name: "Ripple",
	category: "gl-transitions",
	keywords: ["ripple"],
	params: [
		{
			key: "amplitude",
			label: "amplitude",
			type: "number",
			default: 100.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "speed",
			label: "speed",
			type: "number",
			default: 50.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-ripple",
		buildUniforms: ({ transitionParams }) => ({
			amplitude: transitionParams.amplitude as number,
			speed: transitionParams.speed as number,
		}),
	},
};
