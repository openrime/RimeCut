import type { TransitionDefinition } from "../types";

export const burnTransitionDefinition: TransitionDefinition = {
	type: "transition-burn",
	name: "Burn",
	category: "gl-transitions",
	keywords: ["burn"],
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
			default: 0.9,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "colorZ",
			label: "color Z",
			type: "number",
			default: 0.4,
			min: -1,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-burn",
		buildUniforms: ({ transitionParams }) => ({
			colorX: transitionParams.colorX as number,
			colorY: transitionParams.colorY as number,
			colorZ: transitionParams.colorZ as number,
		}),
	},
};
