import type { TransitionDefinition } from "../types";

export const dreamyZoomTransitionDefinition: TransitionDefinition = {
	type: "transition-dreamy-zoom",
	name: "Dreamy Zoom",
	category: "gl-transitions",
	keywords: ["dreamy", "zoom"],
	params: [
		{
			key: "rotation",
			label: "rotation",
			type: "number",
			default: 6.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "scale",
			label: "scale",
			type: "number",
			default: 1.2,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-dreamy-zoom",
		buildUniforms: ({ transitionParams }) => ({
			rotation: transitionParams.rotation as number,
			scale: transitionParams.scale as number,
		}),
	},
};
