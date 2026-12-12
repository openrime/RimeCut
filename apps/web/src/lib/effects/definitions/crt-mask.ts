import type { EffectDefinition } from "../types";

export const crtMaskEffectDefinition: EffectDefinition = {
	type: "effect-crt-mask",
	name: "Crt Mask",
	category: "stylize",
	keywords: ["crt", "mask", "mask,", "emulating", "look"],
	params: [
		{
			key: "Amount",
			label: "Amount",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "style",
			label: "Style",
			type: "number",
			default: 0,
			min: 0,
			max: 3,
			step: 1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-crt-mask",
				uniforms: ({ effectParams }) => ({
					Amount: effectParams.Amount as number,
					style: effectParams.style as number,
				}),
			},
		],
	},
};
