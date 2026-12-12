import type { TransitionDefinition } from "../types";

export const splitSlideInOutHorizontalTransitionDefinition: TransitionDefinition =
	{
		type: "transition-split-slide-in-out-horizontal",
		name: "Split Slide In Out Horizontal",
		category: "gl-transitions",
		keywords: ["split", "slide", "out", "horizontal"],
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
			shader: "transition-split-slide-in-out-horizontal",
			buildUniforms: ({ transitionParams }) => ({
				reverse: transitionParams.reverse as number,
			}),
		},
	};
