import type { EffectDefinition } from "../types";

export const kuwaharaEffectDefinition: EffectDefinition = {
	type: "effect-kuwahara",
	name: "Kuwahara",
	category: "stylize",
	keywords: ["kuwahara", "oil", "paint", "artistic"],
	params: [
		{
			key: "radius",
			label: "radius",
			type: "number",
			default: 3.0,
			min: 1.0,
			max: 10.0,
			step: 1.0,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-kuwahara",
				uniforms: ({ effectParams }) => ({
					radius: effectParams.radius as number,
				}),
			},
		],
	},
};
