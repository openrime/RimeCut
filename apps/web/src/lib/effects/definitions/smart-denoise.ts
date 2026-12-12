import type { EffectDefinition } from "../types";

export const smartDenoiseEffectDefinition: EffectDefinition = {
	type: "effect-smart-denoise",
	name: "Smart Denoise",
	category: "filter",
	keywords: ["denoise", "noise", "smart", "adaptive"],
	params: [
		{
			key: "kSigma",
			label: "kernel factor",
			type: "number",
			default: 2.0,
			min: 0.5,
			max: 4.0,
			step: 0.1,
		},
		{
			key: "sigma",
			label: "sigma",
			type: "number",
			default: 3.0,
			min: 0.5,
			max: 10.0,
			step: 0.25,
		},
		{
			key: "threshold",
			label: "threshold",
			type: "number",
			default: 0.1,
			min: 0.001,
			max: 0.5,
			step: 0.005,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-smart-denoise",
				uniforms: ({ effectParams }) => ({
					kSigma: effectParams.kSigma as number,
					sigma: effectParams.sigma as number,
					threshold: effectParams.threshold as number,
				}),
			},
		],
	},
};
