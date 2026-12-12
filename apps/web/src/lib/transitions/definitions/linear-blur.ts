import type { TransitionDefinition } from "../types";

export const linearBlurTransitionDefinition: TransitionDefinition = {
	type: "transition-linear-blur",
	name: "Linear Blur",
	category: "gl-transitions",
	keywords: ["linear", "blur"],
	params: [
		{
			key: "intensity",
			label: "intensity",
			type: "number",
			default: 0.1,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-linear-blur",
		buildUniforms: ({ transitionParams }) => ({
			intensity: transitionParams.intensity as number,
		}),
	},
};
