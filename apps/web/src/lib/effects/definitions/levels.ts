import type { EffectDefinition } from "../types";

export const levelsEffectDefinition: EffectDefinition = {
	type: "effect-levels",
	name: "Levels",
	category: "color",
	keywords: ["levels", "input", "output", "gamma", "range"],
	params: [
		{
			key: "gamma",
			label: "gamma",
			type: "number",
			default: 1.0,
			min: 0.2,
			max: 5.0,
			step: 0.05,
		},
		{
			key: "inputBlack",
			label: "input black",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "inputWhite",
			label: "input white",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "outputBlack",
			label: "output black",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "outputWhite",
			label: "output white",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-levels",
				uniforms: ({ effectParams }) => ({
					gamma: effectParams.gamma as number,
					inputBlack: effectParams.inputBlack as number,
					inputWhite: effectParams.inputWhite as number,
					outputBlack: effectParams.outputBlack as number,
					outputWhite: effectParams.outputWhite as number,
				}),
			},
		],
	},
};
