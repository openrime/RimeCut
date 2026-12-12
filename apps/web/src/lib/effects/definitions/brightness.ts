import type { EffectDefinition } from "../types";

export const brightnessEffectDefinition: EffectDefinition = {
	type: "effect-brightness",
	name: "Brightness",
	category: "color",
	keywords: ["brightness"],
	discoverable: false,
	params: [
		{
			key: "bright",
			label: "bright",
			type: "number",
			default: 0.0,
			min: -1.0,
			max: 1.0,
			step: 0.02,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-brightness",
				uniforms: ({ effectParams }) => ({
					bright: effectParams.bright as number,
				}),
			},
		],
	},
};
