import type { EffectDefinition } from "../types";

export const unsharpMaskEffectDefinition: EffectDefinition = {
	type: "effect-unsharp-mask",
	name: "Unsharp Mask",
	category: "filter",
	keywords: ["unsharp", "mask", "sharpen", "detail"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 5.0,
			step: 0.05,
		},
		{
			key: "radius",
			label: "radius",
			type: "number",
			default: 2.0,
			min: 0.0,
			max: 10.0,
			step: 0.1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-unsharp-mask",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
					radius: effectParams.radius as number,
				}),
			},
		],
	},
};
