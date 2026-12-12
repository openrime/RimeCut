import type { EffectDefinition } from "../types";

export const ditherBayerEffectDefinition: EffectDefinition = {
	type: "effect-dither-bayer",
	name: "Dither Bayer",
	category: "halftone",
	keywords: ["dither", "bayer", "bayer", "style", "dithering"],
	params: [
		{
			key: "colorize",
			label: "colorize",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "matrixMode",
			label: "matrixMode",
			type: "number",
			default: 2,
			min: 0,
			max: 2,
			step: 1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-dither-bayer",
				uniforms: ({ effectParams }) => ({
					colorize: effectParams.colorize as number,
					matrixMode: effectParams.matrixMode as number,
				}),
			},
		],
	},
};
