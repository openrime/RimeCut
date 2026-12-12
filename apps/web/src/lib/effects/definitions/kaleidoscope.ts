import type { EffectDefinition } from "../types";

export const kaleidoscopeEffectDefinition: EffectDefinition = {
	type: "effect-kaleidoscope",
	name: "Kaleidoscope",
	category: "stylize",
	keywords: ["kaleidoscope"],
	params: [
		{
			key: "angle",
			label: "angle",
			type: "number",
			default: 0,
			min: -1,
			max: 1,
			step: 0.02,
		},
		{
			key: "centerX",
			label: "center X",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "centerY",
			label: "center Y",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "sides",
			label: "sides",
			type: "number",
			default: 6,
			min: 1,
			max: 32,
			step: 0.31,
		},
		{
			key: "slidex",
			label: "slidex",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "slidey",
			label: "slidey",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-kaleidoscope",
				uniforms: ({ effectParams }) => ({
					angle: effectParams.angle as number,
					centerX: effectParams.centerX as number,
					centerY: effectParams.centerY as number,
					sides: effectParams.sides as number,
					slidex: effectParams.slidex as number,
					slidey: effectParams.slidey as number,
				}),
			},
		],
	},
};
