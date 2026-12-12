import type { EffectDefinition } from "../types";

export const glitchAnalogEffectDefinition: EffectDefinition = {
	type: "effect-glitch-analog",
	name: "Glitch Analog",
	category: "glitch",
	keywords: ["glitch", "analog", "tv", "sync", "scanline"],
	params: [
		{
			key: "amount",
			label: "amount",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "hsync",
			label: "H sync",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 2.0,
			step: 0.01,
		},
		{
			key: "scanLineMix",
			label: "scan line mix",
			type: "number",
			default: 0.5,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
		{
			key: "scanLineSize",
			label: "scan line size",
			type: "number",
			default: 5.0,
			min: 1.0,
			max: 10.0,
			step: 0.5,
		},
		{
			key: "vsync",
			label: "V sync",
			type: "number",
			default: 0.0,
			min: 0.0,
			max: 2.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-glitch-analog",
				uniforms: ({ effectParams }) => ({
					amount: effectParams.amount as number,
					hsync: effectParams.hsync as number,
					scanLineMix: effectParams.scanLineMix as number,
					scanLineSize: effectParams.scanLineSize as number,
					vsync: effectParams.vsync as number,
				}),
			},
		],
	},
};
