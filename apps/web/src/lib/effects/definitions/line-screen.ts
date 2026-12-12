import type { EffectDefinition } from "../types";

export const lineScreenEffectDefinition: EffectDefinition = {
	type: "effect-line-screen",
	name: "Line Screen",
	category: "halftone",
	keywords: ["line", "screen", "halftone", "stripe"],
	params: [
		{
			key: "angle",
			label: "angle",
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
			key: "fill",
			label: "fill",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "offset",
			label: "offset",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "scale",
			label: "scale",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 2.0,
			step: 0.02,
		},
		{
			key: "sharpness",
			label: "sharpness",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 10.0,
			step: 0.1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-line-screen",
				uniforms: ({ effectParams }) => ({
					angle: effectParams.angle as number,
					colorize: effectParams.colorize as number,
					fill: effectParams.fill as number,
					offset: effectParams.offset as number,
					scale: effectParams.scale as number,
					sharpness: effectParams.sharpness as number,
				}),
			},
		],
	},
};
