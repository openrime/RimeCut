import type { TransitionDefinition } from "../types";

export const randomsquaresTransitionDefinition: TransitionDefinition = {
	type: "transition-randomsquares",
	name: "Randomsquares",
	category: "gl-transitions",
	keywords: ["randomsquares"],
	params: [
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
			default: 10.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "smoothness",
			label: "smoothness",
			type: "number",
			default: 0.5,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-randomsquares",
		buildUniforms: ({ transitionParams }) => ({
			sizeX: transitionParams.sizeX as number,
			sizeY: transitionParams.sizeY as number,
			smoothness: transitionParams.smoothness as number,
		}),
	},
};
