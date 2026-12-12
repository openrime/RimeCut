import type { TransitionDefinition } from "../types";

export const windTransitionDefinition: TransitionDefinition = {
	type: "transition-wind",
	name: "Wind",
	category: "gl-transitions",
	keywords: ["wind"],
	params: [
		{
			key: "reversed",
			label: "reversed",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "size",
			label: "size",
			type: "number",
			default: 0.2,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-wind",
		buildUniforms: ({ transitionParams }) => ({
			reversed: transitionParams.reversed as number,
			size: transitionParams.size as number,
		}),
	},
};
