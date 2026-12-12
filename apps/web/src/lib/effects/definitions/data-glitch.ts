import type { EffectDefinition } from "../types";

export const dataGlitchEffectDefinition: EffectDefinition = {
	type: "effect-data-glitch",
	name: "Data Glitch",
	category: "glitch",
	keywords: ["data", "glitch", "corrupt", "block", "digital"],
	params: [
		{
			key: "blockSize",
			label: "block size",
			type: "number",
			default: 20.0,
			min: 1.0,
			max: 100.0,
			step: 1.0,
		},
		{
			key: "intensity",
			label: "intensity",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "seed",
			label: "seed",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-data-glitch",
				uniforms: ({ effectParams }) => ({
					blockSize: effectParams.blockSize as number,
					intensity: effectParams.intensity as number,
					seed: effectParams.seed as number,
				}),
			},
		],
	},
};
