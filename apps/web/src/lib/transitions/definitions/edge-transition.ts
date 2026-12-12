import type { TransitionDefinition } from "../types";

export const edgeTransitionTransitionDefinition: TransitionDefinition = {
	type: "transition-edge-transition",
	name: "Edge Transition",
	category: "gl-transitions",
	keywords: ["edge", "transition"],
	params: [
		{
			key: "edge_brightness",
			label: "edge_brightness",
			type: "number",
			default: 8.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "edge_thickness",
			label: "edge_thickness",
			type: "number",
			default: 0.001,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-edge-transition",
		buildUniforms: ({ transitionParams }) => ({
			edge_brightness: transitionParams.edge_brightness as number,
			edge_thickness: transitionParams.edge_thickness as number,
		}),
	},
};
