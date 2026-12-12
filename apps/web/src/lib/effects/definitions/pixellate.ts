import type { EffectDefinition } from "../types";

export const pixellateEffectDefinition: EffectDefinition = {
	type: "effect-pixellate",
	name: "Pixellate",
	category: "stylize",
	keywords: ["pixellate"],
	params: [
		{
			key: "cell_size",
			label: "cell_size",
			type: "number",
			default: 0.125,
			min: 0.001,
			max: 0.5,
			step: 0.005,
		},
		{
			key: "shape",
			label: "shape",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-pixellate",
				uniforms: ({ effectParams }) => ({
					cell_size: effectParams.cell_size as number,
					shape: effectParams.shape as number,
				}),
			},
		],
	},
};
