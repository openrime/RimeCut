import type { TransitionDefinition } from "../types";

export const directionalWipeTransitionDefinition: TransitionDefinition = {
	type: "transition-directional-wipe",
	name: "Directional Wipe",
	category: "wipe",
	keywords: ["wipe", "directional", "angle"],
	params: [
		{
			key: "directionX",
			label: "Direction X",
			type: "number",
			default: 1.0,
			min: -1,
			max: 1,
			step: 0.1,
		},
		{
			key: "directionY",
			label: "Direction Y",
			type: "number",
			default: -1.0,
			min: -1,
			max: 1,
			step: 0.1,
		},
		{
			key: "smoothness",
			label: "Smoothness",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-directional-wipe",
		buildUniforms: ({ transitionParams }) => ({
			directionX: transitionParams.directionX as number,
			directionY: transitionParams.directionY as number,
			smoothness: transitionParams.smoothness as number,
		}),
	},
};
