import type { EffectDefinition } from "../types";

export const sharpenEffectDefinition: EffectDefinition = {
	type: "effect-sharpen",
	name: "Sharpen",
	category: "filter",
	keywords: ["sharpen", "crisp", "detail"],
	params: [
		{
			key: "intensity",
			label: "intensity",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 5.0,
			step: 0.05,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-sharpen",
				uniforms: ({ effectParams }) => ({
					intensity: effectParams.intensity as number,
				}),
			},
		],
	},
};
