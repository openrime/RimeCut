import type { EffectDefinition } from "../types";

export const rgbShiftEffectDefinition: EffectDefinition = {
	type: "effect-rgb-shift",
	name: "RGB Shift",
	category: "glitch",
	keywords: ["rgb", "shift", "split", "channel", "glitch"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 10.0,
			min: 0.0,
			max: 50.0,
			step: 0.5,
		},
		{
			key: "angle",
			label: "angle",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 360.0,
			step: 1.0,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-rgb-shift",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
					angle: effectParams.angle as number,
				}),
			},
		],
	},
};
