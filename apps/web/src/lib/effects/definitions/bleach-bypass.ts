import type { EffectDefinition } from "../types";

export const bleachBypassEffectDefinition: EffectDefinition = {
	type: "effect-bleach-bypass",
	name: "Bleach Bypass",
	category: "color",
	keywords: ["bleach", "bypass"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-bleach-bypass",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
				}),
			},
		],
	},
};
