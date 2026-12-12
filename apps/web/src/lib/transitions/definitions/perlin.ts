import type { TransitionDefinition } from "../types";

export const perlinTransitionDefinition: TransitionDefinition = {
	type: "transition-perlin",
	name: "Perlin",
	category: "gl-transitions",
	keywords: ["perlin"],
	params: [
		{
			key: "scale",
			label: "scale",
			type: "number",
			default: 4.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "seed",
			label: "seed",
			type: "number",
			default: 12.9898,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "smoothness",
			label: "smoothness",
			type: "number",
			default: 0.01,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-perlin",
		buildUniforms: ({ transitionParams }) => ({
			scale: transitionParams.scale as number,
			seed: transitionParams.seed as number,
			smoothness: transitionParams.smoothness as number,
		}),
	},
};
