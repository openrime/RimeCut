import type { TransitionDefinition } from "../types";

export const filmBurnTransitionDefinition: TransitionDefinition = {
	type: "transition-film-burn",
	name: "Film Burn",
	category: "gl-transitions",
	keywords: ["film", "burn"],
	params: [
		{
			key: "Seed",
			label: "Seed",
			type: "number",
			default: 2.31,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-film-burn",
		buildUniforms: ({ transitionParams }) => ({
			Seed: transitionParams.Seed as number,
		}),
	},
};
