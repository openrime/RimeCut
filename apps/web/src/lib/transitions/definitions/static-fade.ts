import type { TransitionDefinition } from "../types";

export const staticFadeTransitionDefinition: TransitionDefinition = {
	type: "transition-static-fade",
	name: "Static Fade",
	category: "gl-transitions",
	keywords: ["static", "fade"],
	params: [
		{
			key: "n_noise_pixels",
			label: "n_noise_pixels",
			type: "number",
			default: 200.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "static_luminosity",
			label: "static_luminosity",
			type: "number",
			default: 0.8,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-static-fade",
		buildUniforms: ({ transitionParams }) => ({
			n_noise_pixels: transitionParams.n_noise_pixels as number,
			static_luminosity: transitionParams.static_luminosity as number,
		}),
	},
};
