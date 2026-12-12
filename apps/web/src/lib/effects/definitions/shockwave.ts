import type { EffectDefinition } from "../types";

export const shockwaveEffectDefinition: EffectDefinition = {
	type: "effect-shockwave",
	name: "Shockwave",
	category: "distort",
	keywords: ["shockwave"],
	params: [
		{
			key: "background",
			label: "background",
			type: "number",
			default: 1.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "centerX",
			label: "center X",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "centerY",
			label: "center Y",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "distortion",
			label: "distortion",
			type: "number",
			default: 10,
			min: 1,
			max: 20,
			step: 0.19,
		},
		{
			key: "magnitude",
			label: "magnitude",
			type: "number",
			default: 0.08,
			min: 0,
			max: 0.2,
			step: 0.002,
		},
		{
			key: "positionVal",
			label: "positionVal",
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
				shader: "effect-shockwave",
				uniforms: ({ effectParams }) => ({
					background: effectParams.background as number,
					centerX: effectParams.centerX as number,
					centerY: effectParams.centerY as number,
					distortion: effectParams.distortion as number,
					magnitude: effectParams.magnitude as number,
					positionVal: effectParams.positionVal as number,
				}),
			},
		],
	},
};
