import type { TransitionDefinition } from "../types";

export const fadecolorTransitionDefinition: TransitionDefinition = {
	type: "transition-fadecolor",
	name: "Fadecolor",
	category: "gl-transitions",
	keywords: ["fadecolor"],
	params: [
		{
			key: "colorX",
			label: "color X",
			type: "number",
			default: 3.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "colorY",
			label: "color Y",
			type: "number",
			default: 0.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "colorZ",
			label: "color Z",
			type: "number",
			default: 0.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "colorPhase",
			label: "colorPhase",
			type: "number",
			default: 0.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-fadecolor",
		buildUniforms: ({ transitionParams }) => ({
			colorX: transitionParams.colorX as number,
			colorY: transitionParams.colorY as number,
			colorZ: transitionParams.colorZ as number,
			colorPhase: transitionParams.colorPhase as number,
		}),
	},
};
