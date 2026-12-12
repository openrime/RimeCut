import type { EffectDefinition } from "../types";

export const colorControlsEffectDefinition: EffectDefinition = {
	type: "effect-color-controls",
	name: "Color Controls",
	category: "color",
	keywords: ["color", "controls"],
	discoverable: false,
	params: [
		{
			key: "bright",
			label: "bright",
			type: "number",
			default: 0.0,
			min: -1.0,
			max: 1.0,
			step: 0.02,
		},
		{
			key: "contrast",
			label: "contrast",
			type: "number",
			default: 1.0,
			min: -4.0,
			max: 4.0,
			step: 0.08,
		},
		{
			key: "hue",
			label: "hue",
			type: "number",
			default: 0.0,
			min: -1.0,
			max: 1.0,
			step: 0.02,
		},
		{
			key: "saturation",
			label: "saturation",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 4.0,
			step: 0.04,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-color-controls",
				uniforms: ({ effectParams }) => ({
					bright: effectParams.bright as number,
					contrast: effectParams.contrast as number,
					hue: effectParams.hue as number,
					saturation: effectParams.saturation as number,
				}),
			},
		],
	},
};
