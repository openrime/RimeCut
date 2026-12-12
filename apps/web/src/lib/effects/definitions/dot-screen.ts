import type { EffectDefinition } from "../types";

export const dotScreenEffectDefinition: EffectDefinition = {
	type: "effect-dot-screen",
	name: "Dot Screen",
	category: "halftone",
	keywords: ["dot", "screen", "halftone", "retro", "print"],
	params: [
		{
			key: "angle",
			label: "angle",
			type: "number",
			default: 0.0,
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
				shader: "effect-dot-screen",
				uniforms: ({ effectParams }) => ({
					angle: effectParams.angle as number,
					colorize: effectParams.colorize as number,
					scale: effectParams.scale as number,
					sharpness: effectParams.sharpness as number,
				}),
			},
		],
	},
};
