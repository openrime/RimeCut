import type { TransitionDefinition } from "../types";

export const rollsTransitionDefinition: TransitionDefinition = {
	type: "transition-rolls",
	name: "Rolls",
	category: "gl-transitions",
	keywords: ["rolls"],
	params: [
		{
			key: "RotDown",
			label: "RotDown",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "type",
			label: "type",
			type: "number",
			default: 0.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-rolls",
		buildUniforms: ({ transitionParams }) => ({
			RotDown: transitionParams.RotDown as number,
			type: transitionParams.type as number,
		}),
	},
};
