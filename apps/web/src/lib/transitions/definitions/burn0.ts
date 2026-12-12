import type { TransitionDefinition } from "../types";

export const burn0TransitionDefinition: TransitionDefinition = {
	type: "transition-burn0",
	name: "Burn0",
	category: "gl-transitions",
	keywords: ["burn0"],
	params: [
		{
			key: "burnColorX",
			label: "burnColor X",
			type: "number",
			default: 3.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "burnColorY",
			label: "burnColor Y",
			type: "number",
			default: 1.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "burnColorZ",
			label: "burnColor Z",
			type: "number",
			default: 0.5,
			min: -1,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-burn0",
		buildUniforms: ({ transitionParams }) => ({
			burnColorX: transitionParams.burnColorX as number,
			burnColorY: transitionParams.burnColorY as number,
			burnColorZ: transitionParams.burnColorZ as number,
		}),
	},
};
