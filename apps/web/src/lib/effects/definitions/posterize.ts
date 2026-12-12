import type { EffectDefinition } from "../types";

export const posterizeEffectDefinition: EffectDefinition = {
	type: "effect-posterize",
	name: "Posterize",
	category: "stylize",
	keywords: ["posterize", "posterizes", "image"],
	params: [
		{
			key: "gamma",
			label: "Gamma",
			type: "number",
			default: 1.25,
			min: 0.5,
			max: 2,
			step: 0.015,
		},
		{
			key: "numColors",
			label: "Quality",
			type: "number",
			default: 6,
			min: 3,
			max: 32,
			step: 0.29,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-posterize",
				uniforms: ({ effectParams }) => ({
					gamma: effectParams.gamma as number,
					numColors: effectParams.numColors as number,
				}),
			},
		],
	},
};
