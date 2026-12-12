import type { EffectDefinition } from "../types";

export const colorPosterizeEffectDefinition: EffectDefinition = {
	type: "effect-color-posterize",
	name: "Color Posterize",
	category: "color",
	keywords: ["color", "posterize"],
	params: [
		{
			key: "levels",
			label: "levels",
			type: "number",
			default: 30,
			min: 2,
			max: 30,
			step: 0.28,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-color-posterize",
				uniforms: ({ effectParams }) => ({
					levels: effectParams.levels as number,
				}),
			},
		],
	},
};
