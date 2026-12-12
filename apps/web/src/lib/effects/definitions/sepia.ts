import type { EffectDefinition } from "../types";

export const sepiaEffectDefinition: EffectDefinition = {
	type: "effect-sepia",
	name: "Sepia",
	category: "color",
	keywords: ["sepia"],
	params: [
		{
			key: "contrast",
			label: "contrast",
			type: "number",
			default: 0.8,
			min: 0.8,
			max: 1.2,
			step: 0.004,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-sepia",
				uniforms: ({ effectParams }) => ({
					contrast: effectParams.contrast as number,
				}),
			},
		],
	},
};
