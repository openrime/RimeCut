import type { EffectDefinition } from "../types";
import { hexColorToUniform } from "../types";

export const falseColorEffectDefinition: EffectDefinition = {
	type: "effect-false-color",
	name: "False Color",
	category: "color",
	keywords: ["false", "color"],
	params: [
		{
			key: "brightColor",
			label: "brightColor",
			type: "color",
			default: "#ffffff",
		},
		{
			key: "darkColor",
			label: "darkColor",
			type: "color",
			default: "#000000",
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-false-color",
				uniforms: ({ effectParams }) => ({
					brightColor: hexColorToUniform(effectParams.brightColor as string),
					darkColor: hexColorToUniform(effectParams.darkColor as string),
				}),
			},
		],
	},
};
