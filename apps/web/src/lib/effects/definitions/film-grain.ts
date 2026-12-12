import type { EffectDefinition } from "../types";

export const filmGrainEffectDefinition: EffectDefinition = {
	type: "effect-film-grain",
	name: "Film Grain",
	category: "film",
	keywords: ["film", "grain", "noise", "texture", "analog"],
	params: [
		{
			key: "intensity",
			label: "intensity",
			type: "number",
			default: 0.3,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "size",
			label: "size",
			type: "number",
			default: 1.0,
			min: 0.5,
			max: 3.0,
			step: 0.1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-film-grain",
				uniforms: ({ effectParams }) => ({
					intensity: effectParams.intensity as number,
					size: effectParams.size as number,
				}),
			},
		],
	},
};
