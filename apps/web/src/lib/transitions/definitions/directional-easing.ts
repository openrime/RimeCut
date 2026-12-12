import type { TransitionDefinition } from "../types";

export const directionalEasingTransitionDefinition: TransitionDefinition = {
	type: "transition-directional-easing",
	name: "Directional Easing",
	category: "gl-transitions",
	keywords: ["directional", "easing"],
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
	],
	renderer: {
		shader: "transition-directional-easing",
		buildUniforms: ({ transitionParams }) => ({
			directionX: transitionParams.directionX as number,
			directionY: transitionParams.directionY as number,
		}),
	},
};
