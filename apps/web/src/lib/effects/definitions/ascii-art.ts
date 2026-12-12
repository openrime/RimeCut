import type { EffectDefinition } from "../types";

export const asciiArtEffectDefinition: EffectDefinition = {
	type: "effect-ascii-art",
	name: "ASCII Art",
	category: "stylize",
	keywords: ["ascii", "text", "retro", "characters"],
	params: [
		{
			key: "gamma",
			label: "gamma",
			type: "number",
			default: 1.0,
			min: 0.5,
			max: 2.0,
			step: 0.05,
		},
		{
			key: "size",
			label: "size",
			type: "number",
			default: 0.1,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "tint",
			label: "tint",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-ascii-art",
				uniforms: ({ effectParams }) => ({
					gamma: effectParams.gamma as number,
					size: effectParams.size as number,
					tint: effectParams.tint as number,
				}),
			},
		],
	},
};
