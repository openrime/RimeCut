import type { EffectDefinition } from "../types";

export const convergenceEffectDefinition: EffectDefinition = {
	type: "effect-convergence",
	name: "Convergence",
	category: "glitch",
	keywords: ["convergence"],
	params: [
		{
			key: "color_magnitude",
			label: "color_magnitude",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 2.0,
			step: 0.02,
		},
		{
			key: "horizontal_magnitude",
			label: "horizontal_magnitude",
			type: "number",
			default: 0.125,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "mode",
			label: "mode",
			type: "number",
			default: 0,
			min: 0,
			max: 3,
			step: 1,
		},
		{
			key: "vertical_magnitude",
			label: "vertical_magnitude",
			type: "number",
			default: 0.125,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-convergence",
				uniforms: ({ effectParams }) => ({
					color_magnitude: effectParams.color_magnitude as number,
					horizontal_magnitude: effectParams.horizontal_magnitude as number,
					mode: effectParams.mode as number,
					vertical_magnitude: effectParams.vertical_magnitude as number,
				}),
			},
		],
	},
};
