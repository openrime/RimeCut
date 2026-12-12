import type { EffectDefinition } from "../types";

export const chromaticAberrationEffectDefinition: EffectDefinition = {
	type: "effect-chromatic-aberration",
	name: "Chromatic Aberration",
	category: "distort",
	keywords: ["chromatic", "aberration", "fringe", "prism", "rgb"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 5.0,
			min: 0.0,
			max: 50.0,
			step: 0.5,
		},
		{
			key: "angle",
			label: "angle",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 360.0,
			step: 1.0,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-chromatic-aberration",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
					angle: effectParams.angle as number,
				}),
			},
		],
	},
};
