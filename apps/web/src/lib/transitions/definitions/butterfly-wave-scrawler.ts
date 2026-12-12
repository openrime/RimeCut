import type { TransitionDefinition } from "../types";

export const butterflyWaveScrawlerTransitionDefinition: TransitionDefinition = {
	type: "transition-butterfly-wave-scrawler",
	name: "Butterfly Wave Scrawler",
	category: "gl-transitions",
	keywords: ["butterfly", "wave", "scrawler"],
	params: [
		{
			key: "amplitude",
			label: "amplitude",
			type: "number",
			default: 1.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "colorSeparation",
			label: "colorSeparation",
			type: "number",
			default: 0.3,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "waves",
			label: "waves",
			type: "number",
			default: 30.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-butterfly-wave-scrawler",
		buildUniforms: ({ transitionParams }) => ({
			amplitude: transitionParams.amplitude as number,
			colorSeparation: transitionParams.colorSeparation as number,
			waves: transitionParams.waves as number,
		}),
	},
};
