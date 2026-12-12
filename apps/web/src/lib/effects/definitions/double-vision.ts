import type { EffectDefinition } from "../types";

export const doubleVisionEffectDefinition: EffectDefinition = {
	type: "effect-double-vision",
	name: "Double Vision",
	category: "stylize",
	keywords: ["double", "vision"],
	params: [
		{
			key: "hShift",
			label: "H Shift",
			type: "number",
			default: 0,
			min: -0.05,
			max: 0.05,
			step: 0.001,
		},
		{
			key: "mixAmount1",
			label: "Shift Mix",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "mixAmount2",
			label: "Original Mix",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "vShift",
			label: "V Shift",
			type: "number",
			default: 0,
			min: -0.05,
			max: 0.05,
			step: 0.001,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-double-vision",
				uniforms: ({ effectParams }) => ({
					hShift: effectParams.hShift as number,
					mixAmount1: effectParams.mixAmount1 as number,
					mixAmount2: effectParams.mixAmount2 as number,
					vShift: effectParams.vShift as number,
				}),
			},
		],
	},
};
