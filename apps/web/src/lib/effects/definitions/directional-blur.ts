import type { EffectDefinition } from "../types";

export const directionalBlurEffectDefinition: EffectDefinition = {
	type: "effect-directional-blur",
	name: "Directional Blur",
	category: "filter",
	keywords: ["directional", "blur", "motion", "linear"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 10.0,
			min: 0.0,
			max: 50.0,
			step: 0.5,
		},
		{
			key: "angle",
			label: "angle",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 360.0,
			step: 1.0,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-directional-blur",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
					angle: effectParams.angle as number,
				}),
			},
		],
	},
};
