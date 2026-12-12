import type { TransitionDefinition } from "../types";

export const waterDropTransitionDefinition: TransitionDefinition = {
	type: "transition-water-drop",
	name: "Water Drop",
	category: "gl-transitions",
	keywords: ["water", "drop"],
	params: [
		{
			key: "amplitude",
			label: "amplitude",
			type: "number",
			default: 30.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "speed",
			label: "speed",
			type: "number",
			default: 30.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-water-drop",
		buildUniforms: ({ transitionParams }) => ({
			amplitude: transitionParams.amplitude as number,
			speed: transitionParams.speed as number,
		}),
	},
};
