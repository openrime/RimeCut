import type { EffectDefinition } from "../types";

export const colorInvertEffectDefinition: EffectDefinition = {
	type: "effect-color-invert",
	name: "Color Invert",
	category: "color",
	keywords: ["color", "invert", "inverts", "channels", "input"],
	params: [],
	renderer: {
		passes: [
			{
				shader: "effect-color-invert",
				uniforms: () => ({}),
			},
		],
	},
};
