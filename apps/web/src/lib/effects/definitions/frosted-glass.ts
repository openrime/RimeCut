import type { EffectDefinition } from "../types";

export const frostedGlassEffectDefinition: EffectDefinition = {
	type: "effect-frosted-glass",
	name: "Frosted Glass",
	category: "stylize",
	keywords: ["frosted", "glass"],
	params: [
		{
			key: "magnitude",
			label: "Magnitude",
			type: "number",
			default: 0.01,
			min: 0,
			max: 0.1,
			step: 0.001,
		},
		{
			key: "seed",
			label: "Seed",
			type: "number",
			default: 0.345,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-frosted-glass",
				uniforms: ({ effectParams }) => ({
					magnitude: effectParams.magnitude as number,
					seed: effectParams.seed as number,
				}),
			},
		],
	},
};
