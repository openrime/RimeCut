import type { EffectDefinition } from "../types";

export const fibonacciBokehEffectDefinition: EffectDefinition = {
	type: "effect-fibonacci-bokeh",
	name: "Fibonacci Bokeh",
	category: "filter",
	keywords: ["bokeh", "blur", "fibonacci", "depth", "lens"],
	params: [
		{
			key: "radius",
			label: "radius",
			type: "number",
			default: 10.0,
			min: 0.0,
			max: 50.0,
			step: 0.5,
		},
		{
			key: "samples",
			label: "samples",
			type: "number",
			default: 32.0,
			min: 4.0,
			max: 128.0,
			step: 4.0,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-fibonacci-bokeh",
				uniforms: ({ effectParams }) => ({
					radius: effectParams.radius as number,
					samples: effectParams.samples as number,
				}),
			},
		],
	},
};
