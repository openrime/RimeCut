import type { EffectDefinition } from "../types";

export const halftoneEffectDefinition: EffectDefinition = {
	type: "effect-halftone",
	name: "Halftone",
	category: "halftone",
	keywords: ["halftone", "dot", "print", "retro"],
	params: [
		{
			key: "dotSize",
			label: "dot size",
			type: "number",
			default: 5.0,
			min: 1.0,
			max: 20.0,
			step: 0.5,
		},
		{
			key: "scale",
			label: "scale",
			type: "number",
			default: 1.0,
			min: 0.1,
			max: 5.0,
			step: 0.1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-halftone",
				uniforms: ({ effectParams }) => ({
					dotSize: effectParams.dotSize as number,
					scale: effectParams.scale as number,
				}),
			},
		],
	},
};
