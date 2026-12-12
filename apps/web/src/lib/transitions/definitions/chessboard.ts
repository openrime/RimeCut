import type { TransitionDefinition } from "../types";

export const chessboardTransitionDefinition: TransitionDefinition = {
	type: "transition-chessboard",
	name: "Chessboard",
	category: "gl-transitions",
	keywords: ["chessboard"],
	params: [
		{
			key: "grid_num",
			label: "grid_num",
			type: "number",
			default: 10.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-chessboard",
		buildUniforms: ({ transitionParams }) => ({
			grid_num: transitionParams.grid_num as number,
		}),
	},
};
