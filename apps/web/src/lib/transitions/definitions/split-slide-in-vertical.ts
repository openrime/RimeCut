import type { TransitionDefinition } from "../types";

export const splitSlideInVerticalTransitionDefinition: TransitionDefinition = {
	type: "transition-split-slide-in-vertical",
	name: "Split Slide In Vertical",
	category: "gl-transitions",
	keywords: ["split", "slide", "vertical"],
	params: [
		{
			key: "reverse",
			label: "reverse",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
	],
	renderer: {
		shader: "transition-split-slide-in-vertical",
		buildUniforms: ({ transitionParams }) => ({
			reverse: transitionParams.reverse as number,
		}),
	},
};
