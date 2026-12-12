import type { EffectDefinition } from "../types";

export const vignetteEffectDefinition: EffectDefinition = {
	type: "effect-vignette",
	name: "Vignette",
	category: "film",
	keywords: ["vignette"],
	params: [
		{
			key: "vignette",
			label: "vignette",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "vignetteEdge",
			label: "vignetteEdge",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "vignetteMix",
			label: "vignetteMix",
			type: "number",
			default: 0,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-vignette",
				uniforms: ({ effectParams }) => ({
					vignette: effectParams.vignette as number,
					vignetteEdge: effectParams.vignetteEdge as number,
					vignetteMix: effectParams.vignetteMix as number,
				}),
			},
		],
	},
};
