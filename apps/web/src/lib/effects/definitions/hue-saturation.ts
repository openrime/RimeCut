import type { EffectDefinition } from "../types";

export const hueSaturationEffectDefinition: EffectDefinition = {
	type: "effect-hue-saturation",
	name: "Hue / Saturation",
	category: "color",
	keywords: ["hue", "saturation", "color shift"],
	discoverable: false,
	params: [
		{
			key: "hue",
			label: "hue",
			type: "number",
			default: 0.0,
			min: -0.5,
			max: 0.5,
			step: 0.01,
		},
		{
			key: "saturation",
			label: "saturation",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 2.0,
			step: 0.02,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-hue-saturation",
				uniforms: ({ effectParams }) => ({
					hue: effectParams.hue as number,
					saturation: effectParams.saturation as number,
				}),
			},
		],
	},
};
