import type { TransitionDefinition } from "../types";

export const boxTransitionDefinition: TransitionDefinition = {
	type: "transition-box",
	name: "Box",
	category: "gl-transitions",
	keywords: ["box"],
	params: [
		{
			key: "location",
			label: "location",
			type: "number",
			default: 0.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "rectIn",
			label: "rectIn",
			type: "number",
			default: 1.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-box",
		buildUniforms: ({ transitionParams }) => ({
			location: transitionParams.location as number,
			rectIn: transitionParams.rectIn as number,
		}),
	},
};
