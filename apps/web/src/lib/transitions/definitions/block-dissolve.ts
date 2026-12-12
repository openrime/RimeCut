import type { TransitionDefinition } from "../types";

export const blockDissolveTransitionDefinition: TransitionDefinition = {
	type: "transition-block-dissolve",
	name: "Block Dissolve",
	category: "gl-transitions",
	keywords: ["block", "dissolve"],
	params: [
		{
			key: "blocksize",
			label: "blocksize",
			type: "number",
			default: 0.02,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-block-dissolve",
		buildUniforms: ({ transitionParams }) => ({
			blocksize: transitionParams.blocksize as number,
		}),
	},
};
