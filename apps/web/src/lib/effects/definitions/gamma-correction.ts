import type { EffectDefinition } from "../types";

export const gammaCorrectionEffectDefinition: EffectDefinition = {
	type: "effect-gamma-correction",
	name: "Gamma Correction",
	category: "color",
	keywords: ["gamma", "correction"],
	params: [
		{
			key: "gamma",
			label: "gamma",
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
				shader: "effect-gamma-correction",
				uniforms: ({ effectParams }) => ({
					gamma: effectParams.gamma as number,
				}),
			},
		],
	},
};
