import type { TransitionDefinition } from "../types";

export const morphTransitionDefinition: TransitionDefinition = {
	type: "transition-morph",
	name: "Morph",
	category: "gl-transitions",
	keywords: ["morph"],
	params: [
		{
			key: "strength",
			label: "strength",
			type: "number",
			default: 0.1,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-morph",
		buildUniforms: ({ transitionParams }) => ({
			strength: transitionParams.strength as number,
		}),
	},
};
