import type { EffectDefinition } from "../types";
import { hexColorToUniform } from "../types";

export const crosshatchEffectDefinition: EffectDefinition = {
	type: "effect-crosshatch",
	name: "Crosshatch",
	category: "halftone",
	keywords: ["crosshatch"],
	params: [
		{
			key: "back",
			label: "back",
			type: "color",
			default: "#ffffff",
		},
		{
			key: "front",
			label: "front",
			type: "color",
			default: "#ffffff",
		},
		{
			key: "greyscale",
			label: "greyscale",
			type: "number",
			default: 0.75,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "invert",
			label: "invert",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "separation",
			label: "separation",
			type: "number",
			default: 0.25,
			min: 0.0,
			max: 0.5,
			step: 0.005,
		},
		{
			key: "thickness",
			label: "thickness",
			type: "number",
			default: 0.75,
			min: 0.5,
			max: 1.0,
			step: 0.005,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-crosshatch",
				uniforms: ({ effectParams }) => ({
					back: hexColorToUniform(effectParams.back as string),
					front: hexColorToUniform(effectParams.front as string),
					greyscale: effectParams.greyscale as number,
					invert: effectParams.invert as number,
					separation: effectParams.separation as number,
					thickness: effectParams.thickness as number,
				}),
			},
		],
	},
};
