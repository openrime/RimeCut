import type { TransitionDefinition } from "../types";

export const luminanceMeltTransitionDefinition: TransitionDefinition = {
	type: "transition-luminance-melt",
	name: "Luminance Melt",
	category: "gl-transitions",
	keywords: ["luminance", "melt"],
	params: [
		{
			key: "above",
			label: "above",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "direction",
			label: "direction",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "l_threshold",
			label: "l_threshold",
			type: "number",
			default: 0.8,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-luminance-melt",
		buildUniforms: ({ transitionParams }) => ({
			above: transitionParams.above as number,
			direction: transitionParams.direction as number,
			l_threshold: transitionParams.l_threshold as number,
		}),
	},
};
