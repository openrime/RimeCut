import type { TransitionDefinition } from "../types";

export const overexposureTransitionDefinition: TransitionDefinition = {
	type: "transition-overexposure",
	name: "Overexposure",
	category: "gl-transitions",
	keywords: ["overexposure"],
	params: [
		{
			key: "strength",
			label: "strength",
			type: "number",
			default: 0.6,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-overexposure",
		buildUniforms: ({ transitionParams }) => ({
			strength: transitionParams.strength as number,
		}),
	},
};
