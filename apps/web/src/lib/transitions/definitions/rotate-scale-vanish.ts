import type { TransitionDefinition } from "../types";

export const rotateScaleVanishTransitionDefinition: TransitionDefinition = {
	type: "transition-rotate-scale-vanish",
	name: "Rotate Scale Vanish",
	category: "gl-transitions",
	keywords: ["rotate", "scale", "vanish"],
	params: [
		{
			key: "FadeInSecond",
			label: "FadeInSecond",
			type: "number",
			default: 1.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "ReverseEffect",
			label: "ReverseEffect",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "ReverseRotation",
			label: "ReverseRotation",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
	],
	renderer: {
		shader: "transition-rotate-scale-vanish",
		buildUniforms: ({ transitionParams }) => ({
			FadeInSecond: transitionParams.FadeInSecond as number,
			ReverseEffect: transitionParams.ReverseEffect as number,
			ReverseRotation: transitionParams.ReverseRotation as number,
		}),
	},
};
