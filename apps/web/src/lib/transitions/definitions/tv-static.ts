import type { TransitionDefinition } from "../types";

export const tvStaticTransitionDefinition: TransitionDefinition = {
	type: "transition-tv-static",
	name: "Tv Static",
	category: "gl-transitions",
	keywords: ["static"],
	params: [
		{
			key: "offset",
			label: "offset",
			type: "number",
			default: 0.05,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-tv-static",
		buildUniforms: ({ transitionParams }) => ({
			offset: transitionParams.offset as number,
		}),
	},
};
