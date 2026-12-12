import type { TransitionDefinition } from "../types";

export const polarFunctionTransitionDefinition: TransitionDefinition = {
	type: "transition-polar-function",
	name: "Polar Function",
	category: "gl-transitions",
	keywords: ["polar", "function"],
	params: [
		{
			key: "segments",
			label: "segments",
			type: "number",
			default: 5.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-polar-function",
		buildUniforms: ({ transitionParams }) => ({
			segments: transitionParams.segments as number,
		}),
	},
};
