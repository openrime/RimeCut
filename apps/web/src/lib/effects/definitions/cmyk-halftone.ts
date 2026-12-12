import type { EffectDefinition } from "../types";

export const cmykHalftoneEffectDefinition: EffectDefinition = {
	type: "effect-cmyk-halftone",
	name: "Cmyk Halftone",
	category: "halftone",
	keywords: ["cmyk", "halftone"],
	params: [
		{
			key: "gridSize",
			label: "gridSize",
			type: "number",
			default: 45,
			min: 1,
			max: 256,
			step: 2.55,
		},
		{
			key: "smoothing",
			label: "smoothing",
			type: "number",
			default: 0.15,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-cmyk-halftone",
				uniforms: ({ effectParams }) => ({
					gridSize: effectParams.gridSize as number,
					smoothing: effectParams.smoothing as number,
				}),
			},
		],
	},
};
