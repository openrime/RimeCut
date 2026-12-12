import type { TransitionDefinition } from "../types";

export const windowsliceTransitionDefinition: TransitionDefinition = {
	type: "transition-windowslice",
	name: "Windowslice",
	category: "gl-transitions",
	keywords: ["windowslice"],
	params: [
		{
			key: "count",
			label: "count",
			type: "number",
			default: 10.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "smoothness",
			label: "smoothness",
			type: "number",
			default: 0.5,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-windowslice",
		buildUniforms: ({ transitionParams }) => ({
			count: transitionParams.count as number,
			smoothness: transitionParams.smoothness as number,
		}),
	},
};
