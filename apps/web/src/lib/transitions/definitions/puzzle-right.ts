import type { TransitionDefinition } from "../types";

export const puzzleRightTransitionDefinition: TransitionDefinition = {
	type: "transition-puzzle-right",
	name: "Puzzle Right",
	category: "gl-transitions",
	keywords: ["puzzle", "right"],
	params: [
		{
			key: "dividerWidth",
			label: "dividerWidth",
			type: "number",
			default: 0.005,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "pause",
			label: "pause",
			type: "number",
			default: 0.1,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "sizeX",
			label: "size X",
			type: "number",
			default: 2.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "sizeY",
			label: "size Y",
			type: "number",
			default: 4.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
	],
	renderer: {
		shader: "transition-puzzle-right",
		buildUniforms: ({ transitionParams }) => ({
			dividerWidth: transitionParams.dividerWidth as number,
			pause: transitionParams.pause as number,
			sizeX: transitionParams.sizeX as number,
			sizeY: transitionParams.sizeY as number,
		}),
	},
};
