import type { EffectDefinition } from "../types";

export const pinchEffectDefinition: EffectDefinition = {
	type: "effect-pinch",
	name: "Pinch",
	category: "distort",
	keywords: ["pinch", "squeeze", "distort"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 2.0,
			step: 0.02,
		},
		{
			key: "centerX",
			label: "center X",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "centerY",
			label: "center Y",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "radius",
			label: "radius",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-pinch",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
					centerX: effectParams.centerX as number,
					centerY: effectParams.centerY as number,
					radius: effectParams.radius as number,
				}),
			},
		],
	},
};
