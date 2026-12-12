import type { TransitionDefinition } from "../types";

export const staticWipeTransitionDefinition: TransitionDefinition = {
	type: "transition-static-wipe",
	name: "Static Wipe",
	category: "gl-transitions",
	keywords: ["static", "wipe"],
	params: [
		{
			key: "u_max_static_span",
			label: "u_max_static_span",
			type: "number",
			default: 0.5,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "u_transitionUpToDown",
			label: "u_transitionUpToDown",
			type: "number",
			default: 1.0,
			min: 0,
			max: 1,
			step: 1,
		},
	],
	renderer: {
		shader: "transition-static-wipe",
		buildUniforms: ({ transitionParams }) => ({
			u_max_static_span: transitionParams.u_max_static_span as number,
			u_transitionUpToDown: transitionParams.u_transitionUpToDown as number,
		}),
	},
};
