import type { TransitionDefinition } from "../types";

export const kaleidoscopeTransitionDefinition: TransitionDefinition = {
	type: "transition-kaleidoscope",
	name: "Kaleidoscope",
	category: "gl-transitions",
	keywords: ["kaleidoscope"],
	params: [
		{
			key: "angle",
			label: "angle",
			type: "number",
			default: 1.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "power",
			label: "power",
			type: "number",
			default: 1.5,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "speed",
			label: "speed",
			type: "number",
			default: 1.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-kaleidoscope",
		buildUniforms: ({ transitionParams }) => ({
			angle: transitionParams.angle as number,
			power: transitionParams.power as number,
			speed: transitionParams.speed as number,
		}),
	},
};
