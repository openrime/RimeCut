import type { TransitionDefinition } from "../types";

export const splitSlideOutHorizontalTransitionDefinition: TransitionDefinition =
	{
		type: "transition-split-slide-out-horizontal",
		name: "Split Slide Out Horizontal",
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
			shader: "transition-split-slide-out-horizontal",
			buildUniforms: ({ transitionParams }) => ({
				reverse: transitionParams.reverse as number,
			}),
		},
	};
