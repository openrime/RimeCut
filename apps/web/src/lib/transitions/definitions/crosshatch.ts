import type { TransitionDefinition } from "../types";

export const crosshatchTransitionDefinition: TransitionDefinition = {
	type: "transition-crosshatch",
	name: "Crosshatch",
	category: "gl-transitions",
	keywords: ["crosshatch"],
	params: [
		{
			key: "centerX",
			label: "center X",
			type: "number",
			default: 2.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "centerY",
			label: "center Y",
			type: "number",
			default: 0.5,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "fadeEdge",
			label: "fadeEdge",
			type: "number",
			default: 0.1,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "threshold",
			label: "threshold",
			type: "number",
			default: 3.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-crosshatch",
		buildUniforms: ({ transitionParams }) => ({
			centerX: transitionParams.centerX as number,
			centerY: transitionParams.centerY as number,
			fadeEdge: transitionParams.fadeEdge as number,
			threshold: transitionParams.threshold as number,
		}),
	},
};
