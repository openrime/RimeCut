import type { EffectDefinition } from "../types";

export const technicolorEffectDefinition: EffectDefinition = {
	type: "effect-technicolor",
	name: "Technicolor",
	category: "stylize",
	keywords: ["technicolor"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "style",
			label: "style",
			type: "number",
			default: 0,
			min: 0,
			max: 2,
			step: 1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-technicolor",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
					style: effectParams.style as number,
				}),
			},
		],
	},
};
