import type { EffectDefinition } from "../types";

export const vibranceEffectDefinition: EffectDefinition = {
	type: "effect-vibrance",
	name: "Vibrance",
	category: "color",
	keywords: ["vibrance"],
	params: [
		{
			key: "vibrance",
			label: "vibrance",
			type: "number",
			default: 0.0,
			min: -0.25,
			max: 0.6,
			step: 0.0085,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-vibrance",
				uniforms: ({ effectParams }) => ({
					vibrance: effectParams.vibrance as number,
				}),
			},
		],
	},
};
