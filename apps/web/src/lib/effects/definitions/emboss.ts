import type { EffectDefinition } from "../types";

export const embossEffectDefinition: EffectDefinition = {
	type: "effect-emboss",
	name: "Emboss",
	category: "stylize",
	keywords: ["emboss", "relief", "3d", "texture"],
	params: [
		{
			key: "brightness",
			label: "brightness",
			type: "number",
			default: 0.5,
			min: 0.25,
			max: 0.75,
			step: 0.01,
		},
		{
			key: "colorize",
			label: "colorize",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "intensity",
			label: "intensity",
			type: "number",
			default: 2.0,
			min: 0.0,
			max: 10.0,
			step: 0.1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-emboss",
				uniforms: ({ effectParams }) => ({
					brightness: effectParams.brightness as number,
					colorize: effectParams.colorize as number,
					intensity: effectParams.intensity as number,
				}),
			},
		],
	},
};
