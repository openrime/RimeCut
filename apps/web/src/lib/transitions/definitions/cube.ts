import type { TransitionDefinition } from "../types";

export const cubeTransitionDefinition: TransitionDefinition = {
	type: "transition-cube",
	name: "Cube",
	category: "gl-transitions",
	keywords: ["cube"],
	params: [
		{
			key: "floating",
			label: "floating",
			type: "number",
			default: 3.0,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "persp",
			label: "persp",
			type: "number",
			default: 0.7,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "reflection",
			label: "reflection",
			type: "number",
			default: 0.4,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "unzoom",
			label: "unzoom",
			type: "number",
			default: 0.3,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-cube",
		buildUniforms: ({ transitionParams }) => ({
			floating: transitionParams.floating as number,
			persp: transitionParams.persp as number,
			reflection: transitionParams.reflection as number,
			unzoom: transitionParams.unzoom as number,
		}),
	},
};
