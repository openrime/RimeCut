import type { EffectDefinition } from "../types";

export const zoomBlurEffectDefinition: EffectDefinition = {
	type: "effect-zoom-blur",
	name: "Zoom Blur",
	category: "filter",
	keywords: ["zoom", "blur", "radial"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 0.3,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "centerX",
			label: "center X",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "centerY",
			label: "center Y",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-zoom-blur",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
					centerX: effectParams.centerX as number,
					centerY: effectParams.centerY as number,
				}),
			},
		],
	},
};
