import type { TransitionDefinition } from "../types";

export const directionalScaledTransitionDefinition: TransitionDefinition = {
	type: "transition-directional-scaled",
	name: "Directional Scaled",
	category: "gl-transitions",
	keywords: ["directional", "scaled"],
	params: [
		{
			key: "directionX",
			label: "direction X",
			type: "number",
			default: 2.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "directionY",
			label: "direction Y",
			type: "number",
			default: 0.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "scale",
			label: "scale",
			type: "number",
			default: 0.7,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-directional-scaled",
		buildUniforms: ({ transitionParams }) => ({
			directionX: transitionParams.directionX as number,
			directionY: transitionParams.directionY as number,
			scale: transitionParams.scale as number,
		}),
	},
};
