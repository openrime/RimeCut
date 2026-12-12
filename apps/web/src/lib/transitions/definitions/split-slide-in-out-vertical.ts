import type { TransitionDefinition } from "../types";

export const splitSlideInOutVerticalTransitionDefinition: TransitionDefinition =
	{
		type: "transition-split-slide-in-out-vertical",
		name: "Split Slide In Out Vertical",
		category: "gl-transitions",
		keywords: ["split", "slide", "out", "vertical"],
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
			shader: "transition-split-slide-in-out-vertical",
			buildUniforms: ({ transitionParams }) => ({
				reverse: transitionParams.reverse as number,
			}),
		},
	};
