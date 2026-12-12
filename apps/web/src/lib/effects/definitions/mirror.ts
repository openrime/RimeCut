import type { EffectDefinition } from "../types";

export const mirrorEffectDefinition: EffectDefinition = {
	type: "effect-mirror",
	name: "Mirror",
	category: "distort",
	keywords: ["mirror"],
	params: [
		{
			key: "horizontal",
			label: "horizontal",
			type: "number",
			default: 1.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "vertical",
			label: "vertical",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-mirror",
				uniforms: ({ effectParams }) => ({
					horizontal: effectParams.horizontal as number,
					vertical: effectParams.vertical as number,
				}),
			},
		],
	},
};
