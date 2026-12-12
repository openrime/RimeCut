import type { EffectDefinition } from "../types";

export const hatchBlurEffectDefinition: EffectDefinition = {
	type: "effect-hatch-blur",
	name: "Hatch Blur",
	category: "filter",
	keywords: ["hatch", "blur"],
	params: [
		{
			key: "angle",
			label: "Angle",
			type: "number",
			default: 0.125,
			min: -1.0,
			max: 1.0,
			step: 0.02,
		},
		{
			key: "quality",
			label: "Quality",
			type: "number",
			default: 16,
			min: 0,
			max: 24,
			step: 1,
		},
		{
			key: "width",
			label: "Width",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-hatch-blur",
				uniforms: ({ effectParams }) => ({
					angle: effectParams.angle as number,
					quality: effectParams.quality as number,
					width: effectParams.width as number,
				}),
			},
		],
	},
};
