import type { TransitionDefinition } from "../types";

export const pinwheelTransitionDefinition: TransitionDefinition = {
	type: "transition-pinwheel",
	name: "Pinwheel",
	category: "gl-transitions",
	keywords: ["pinwheel"],
	params: [
		{
			key: "speed",
			label: "speed",
			type: "number",
			default: 2.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-pinwheel",
		buildUniforms: ({ transitionParams }) => ({
			speed: transitionParams.speed as number,
		}),
	},
};
