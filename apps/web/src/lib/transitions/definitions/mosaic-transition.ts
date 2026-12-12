import type { TransitionDefinition } from "../types";

export const mosaicTransitionTransitionDefinition: TransitionDefinition = {
	type: "transition-mosaic-transition",
	name: "Mosaic Transition",
	category: "gl-transitions",
	keywords: ["mosaic", "transition"],
	params: [
		{
			key: "mosaicNum",
			label: "mosaicNum",
			type: "number",
			default: 10.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-mosaic-transition",
		buildUniforms: ({ transitionParams }) => ({
			mosaicNum: transitionParams.mosaicNum as number,
		}),
	},
};
