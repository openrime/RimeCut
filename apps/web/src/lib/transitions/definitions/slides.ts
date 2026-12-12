import type { TransitionDefinition } from "../types";

export const slidesTransitionDefinition: TransitionDefinition = {
	type: "transition-slides",
	name: "Slides",
	category: "gl-transitions",
	keywords: ["slides"],
	params: [
		{
			key: "In",
			label: "In",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "type",
			label: "type",
			type: "number",
			default: 0.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-slides",
		buildUniforms: ({ transitionParams }) => ({
			In: transitionParams.In as number,
			type: transitionParams.type as number,
		}),
	},
};
