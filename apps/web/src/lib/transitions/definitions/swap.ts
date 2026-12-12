import type { TransitionDefinition } from "../types";

export const swapTransitionDefinition: TransitionDefinition = {
	type: "transition-swap",
	name: "Swap",
	category: "gl-transitions",
	keywords: ["swap"],
	params: [
		{
			key: "depth",
			label: "depth",
			type: "number",
			default: 3.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "perspective",
			label: "perspective",
			type: "number",
			default: 0.2,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "reflection",
			label: "reflection",
			type: "number",
			default: 0.4,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-swap",
		buildUniforms: ({ transitionParams }) => ({
			depth: transitionParams.depth as number,
			perspective: transitionParams.perspective as number,
			reflection: transitionParams.reflection as number,
		}),
	},
};
