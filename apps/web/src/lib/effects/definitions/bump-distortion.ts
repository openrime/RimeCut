import type { EffectDefinition } from "../types";

export const bumpDistortionEffectDefinition: EffectDefinition = {
	type: "effect-bump-distortion",
	name: "Bump Distortion",
	category: "distort",
	keywords: ["bump", "distortion", "bends", "distorts", "image"],
	params: [
		{
			key: "centerX",
			label: "center X",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "centerY",
			label: "center Y",
			type: "number",
			default: 0.5,
			min: 0,
			max: 1,
			step: 0.01,
		},
		{
			key: "level",
			label: "level",
			type: "number",
			default: 0.5,
			min: -1,
			max: 1,
			step: 0.02,
		},
		{
			key: "radius",
			label: "radius",
			type: "number",
			default: 0.25,
			min: 0,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-bump-distortion",
				uniforms: ({ effectParams }) => ({
					centerX: effectParams.centerX as number,
					centerY: effectParams.centerY as number,
					level: effectParams.level as number,
					radius: effectParams.radius as number,
				}),
			},
		],
	},
};
