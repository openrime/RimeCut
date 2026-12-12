import type { EffectDefinition } from "../types";

export const tonemapAcesEffectDefinition: EffectDefinition = {
	type: "effect-tonemap-aces",
	name: "Tonemap ACES",
	category: "color",
	keywords: ["tonemap", "aces", "hdr", "filmic", "exposure"],
	params: [
		{
			key: "exposure",
			label: "exposure",
			type: "number",
			default: 0.0,
			min: -5.0,
			max: 5.0,
			step: 0.1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-tonemap-aces",
				uniforms: ({ effectParams }) => ({
					exposure: effectParams.exposure as number,
				}),
			},
		],
	},
};
