import type { TransitionDefinition } from "../types";

export const angularTransitionDefinition: TransitionDefinition = {
	type: "transition-angular",
	name: "Angular",
	category: "gl-transitions",
	keywords: ["angular"],
	params: [
		{
			key: "startingAngle",
			label: "startingAngle",
			type: "number",
			default: 90.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-angular",
		buildUniforms: ({ transitionParams }) => ({
			startingAngle: transitionParams.startingAngle as number,
		}),
	},
};
