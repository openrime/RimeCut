import type { EffectDefinition } from "../types";

export const twirlEffectDefinition: EffectDefinition = {
	type: "effect-twirl",
	name: "Twirl",
	category: "distort",
	keywords: ["twirl"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 0,
			min: -10,
			max: 10,
			step: 0.2,
		},
		{
			key: "centerX",
			label: "center X",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "centerY",
			label: "center Y",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "radius",
			label: "radius",
			type: "number",
			default: 5,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-twirl",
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
