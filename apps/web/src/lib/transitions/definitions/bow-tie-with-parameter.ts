import type { TransitionDefinition } from "../types";

export const bowTieWithParameterTransitionDefinition: TransitionDefinition = {
	type: "transition-bow-tie-with-parameter",
	name: "Bow Tie With Parameter",
	category: "gl-transitions",
	keywords: ["bow", "tie", "with", "parameter"],
	params: [
		{
			key: "adjust",
			label: "adjust",
			type: "number",
			default: 0.5,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "reverse",
			label: "reverse",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
	],
	renderer: {
		shader: "transition-bow-tie-with-parameter",
		buildUniforms: ({ transitionParams }) => ({
			adjust: transitionParams.adjust as number,
			reverse: transitionParams.reverse as number,
		}),
	},
};
