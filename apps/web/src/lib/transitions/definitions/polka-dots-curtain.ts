import type { TransitionDefinition } from "../types";

export const polkaDotsCurtainTransitionDefinition: TransitionDefinition = {
	type: "transition-polka-dots-curtain",
	name: "Polka Dots Curtain",
	category: "gl-transitions",
	keywords: ["polka", "dots", "curtain"],
	params: [
		{
			key: "centerX",
			label: "center X",
			type: "number",
			default: 2.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "centerY",
			label: "center Y",
			type: "number",
			default: 0.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "dots",
			label: "dots",
			type: "number",
			default: 20.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-polka-dots-curtain",
		buildUniforms: ({ transitionParams }) => ({
			centerX: transitionParams.centerX as number,
			centerY: transitionParams.centerY as number,
			dots: transitionParams.dots as number,
		}),
	},
};
