import type { EffectDefinition } from "../types";

export const bilateralDenoiseEffectDefinition: EffectDefinition = {
	type: "effect-bilateral-denoise",
	name: "Bilateral Denoise",
	category: "filter",
	keywords: ["bilateral", "denoise", "noise", "smooth", "edge"],
	params: [
		{
			key: "sigmaR",
			label: "edge threshold",
			type: "number",
			default: 0.1,
			min: 0.01,
			max: 0.5,
			step: 0.01,
		},
		{
			key: "sigmaS",
			label: "radius",
			type: "number",
			default: 2.0,
			min: 0.5,
			max: 5.0,
			step: 0.25,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-bilateral-denoise",
				uniforms: ({ effectParams }) => ({
					sigmaR: effectParams.sigmaR as number,
					sigmaS: effectParams.sigmaS as number,
				}),
			},
		],
	},
};
