import type { TransitionDefinition } from "../types";

export const hexagonalizeTransitionDefinition: TransitionDefinition = {
	type: "transition-hexagonalize",
	name: "Hexagonalize",
	category: "gl-transitions",
	keywords: ["hexagonalize"],
	params: [
		{
			key: "horizontalHexagons",
			label: "horizontalHexagons",
			type: "number",
			default: 20.0,
			min: -10,
			max: 10,
			step: 0.01,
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
		shader: "transition-hexagonalize",
		buildUniforms: ({ transitionParams }) => ({
			horizontalHexagons: transitionParams.horizontalHexagons as number,
			steps: transitionParams.steps as number,
		}),
	},
};
