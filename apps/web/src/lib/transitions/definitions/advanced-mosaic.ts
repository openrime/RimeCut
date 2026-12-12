import type { TransitionDefinition } from "../types";

export const advancedMosaicTransitionDefinition: TransitionDefinition = {
	type: "transition-advanced-mosaic",
	name: "Advanced Mosaic",
	category: "gl-transitions",
	keywords: ["advanced", "mosaic"],
	params: [
		{
			key: "pixelSize",
			label: "pixelSize",
			type: "number",
			default: 50.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-advanced-mosaic",
		buildUniforms: ({ transitionParams }) => ({
			pixelSize: transitionParams.pixelSize as number,
		}),
	},
};
