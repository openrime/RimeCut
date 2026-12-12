import type { TransitionDefinition } from "../types";

export const splitSlideInHorizontalTransitionDefinition: TransitionDefinition =
	{
		type: "transition-split-slide-in-horizontal",
		name: "Split Slide In Horizontal",
		category: "gl-transitions",
		keywords: ["split", "slide", "horizontal"],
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
			shader: "transition-split-slide-in-horizontal",
			buildUniforms: ({ transitionParams }) => ({
				reverse: transitionParams.reverse as number,
			}),
		},
	};
