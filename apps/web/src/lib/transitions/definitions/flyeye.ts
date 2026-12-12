import type { TransitionDefinition } from "../types";

export const flyeyeTransitionDefinition: TransitionDefinition = {
	type: "transition-flyeye",
	name: "Flyeye",
	category: "gl-transitions",
	keywords: ["flyeye"],
	params: [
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
			key: "size",
			label: "size",
			type: "number",
			default: 0.04,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "zoom",
			label: "zoom",
			type: "number",
			default: 50.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-flyeye",
		buildUniforms: ({ transitionParams }) => ({
			colorSeparation: transitionParams.colorSeparation as number,
			size: transitionParams.size as number,
			zoom: transitionParams.zoom as number,
		}),
	},
};
