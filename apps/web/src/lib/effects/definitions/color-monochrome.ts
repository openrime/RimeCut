import type { EffectDefinition } from "../types";
import { hexColorToUniform } from "../types";

export const colorMonochromeEffectDefinition: EffectDefinition = {
	type: "effect-color-monochrome",
	name: "Color Monochrome",
	category: "color",
	keywords: ["color", "monochrome"],
	params: [
		{
			key: "color",
			label: "color",
			type: "color",
			default: "#ffffff",
		},
		{
			key: "intensity",
			label: "intensity",
			type: "number",
			default: 1,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-color-monochrome",
				uniforms: ({ effectParams }) => ({
					color: hexColorToUniform(effectParams.color as string),
					intensity: effectParams.intensity as number,
				}),
			},
		],
	},
};
