import type { EffectDefinition } from "../types";

export const tonemapReinhardEffectDefinition: EffectDefinition = {
	type: "effect-tonemap-reinhard",
	name: "Tonemap Reinhard",
	category: "color",
	keywords: ["tonemap", "reinhard", "hdr", "exposure"],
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
				shader: "effect-tonemap-reinhard",
				uniforms: ({ effectParams }) => ({
					exposure: effectParams.exposure as number,
				}),
			},
		],
	},
};
