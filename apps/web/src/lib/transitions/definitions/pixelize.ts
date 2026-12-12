import type { TransitionDefinition } from "../types";

export const pixelizeTransitionDefinition: TransitionDefinition = {
	type: "transition-pixelize",
	name: "Pixelize",
	category: "gl-transitions",
	keywords: ["pixelize"],
	params: [
		{
			key: "squaresMinX",
			label: "squaresMin X",
			type: "number",
			default: 2.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "squaresMinY",
			label: "squaresMin Y",
			type: "number",
			default: 20.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "steps",
			label: "steps",
			type: "number",
			default: 50.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-pixelize",
		buildUniforms: ({ transitionParams }) => ({
			squaresMinX: transitionParams.squaresMinX as number,
			squaresMinY: transitionParams.squaresMinY as number,
			steps: transitionParams.steps as number,
		}),
	},
};
