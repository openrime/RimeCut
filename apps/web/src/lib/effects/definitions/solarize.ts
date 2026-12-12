import type { EffectDefinition } from "../types";

export const solarizeEffectDefinition: EffectDefinition = {
	type: "effect-solarize",
	name: "Solarize",
	category: "color",
	keywords: ["solarize", "solarizes", "image"],
	params: [
		{
			key: "centerBrightness",
			label: "centerBrightness",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "colorize",
			label: "colorize",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "inverse",
			label: "inverse",
			type: "number",
			default: 1.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "powerCurve",
			label: "powerCurve",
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
				shader: "effect-solarize",
				uniforms: ({ effectParams }) => ({
					centerBrightness: effectParams.centerBrightness as number,
					colorize: effectParams.colorize as number,
					inverse: effectParams.inverse as number,
					powerCurve: effectParams.powerCurve as number,
				}),
			},
		],
	},
};
