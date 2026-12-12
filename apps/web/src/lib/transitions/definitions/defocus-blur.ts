import type { TransitionDefinition } from "../types";

export const defocusBlurTransitionDefinition: TransitionDefinition = {
	type: "transition-defocus-blur",
	name: "Defocus Blur",
	category: "gl-transitions",
	keywords: ["defocus", "blur"],
	params: [
		{
			key: "blurSize",
			label: "blurSize",
			type: "number",
			default: 0.02,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-defocus-blur",
		buildUniforms: ({ transitionParams }) => ({
			blurSize: transitionParams.blurSize as number,
		}),
	},
};
