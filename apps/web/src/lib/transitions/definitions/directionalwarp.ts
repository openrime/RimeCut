import type { TransitionDefinition } from "../types";

export const directionalwarpTransitionDefinition: TransitionDefinition = {
	type: "transition-directionalwarp",
	name: "Directionalwarp",
	category: "gl-transitions",
	keywords: ["directionalwarp"],
	params: [
		{
			key: "directionX",
			label: "direction X",
			type: "number",
			default: 2.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "directionY",
			label: "direction Y",
			type: "number",
			default: -1.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "smoothness",
			label: "smoothness",
			type: "number",
			default: 0.1,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-directionalwarp",
		buildUniforms: ({ transitionParams }) => ({
			directionX: transitionParams.directionX as number,
			directionY: transitionParams.directionY as number,
			smoothness: transitionParams.smoothness as number,
		}),
	},
};
