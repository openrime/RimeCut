import type { EffectDefinition } from "../types";

export const toonEffectDefinition: EffectDefinition = {
	type: "effect-toon",
	name: "Toon",
	category: "stylize",
	keywords: ["toon"],
	params: [
		{
			key: "normalEdgeThreshold",
			label: "normalEdgeThreshold",
			type: "number",
			default: 0.03,
			min: 0.0,
			max: 0.1,
			step: 0.001,
		},
		{
			key: "qLevel",
			label: "qLevel",
			type: "number",
			default: 32.0,
			min: 2.0,
			max: 64.0,
			step: 0.62,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-toon",
				uniforms: ({ effectParams }) => ({
					normalEdgeThreshold: effectParams.normalEdgeThreshold as number,
					qLevel: effectParams.qLevel as number,
				}),
			},
		],
	},
};
