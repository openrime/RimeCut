import type { TransitionDefinition } from "../types";

export const rectangleTransitionDefinition: TransitionDefinition = {
	type: "transition-rectangle",
	name: "Rectangle",
	category: "gl-transitions",
	keywords: ["rectangle"],
	params: [
		{
			key: "bgcolorX",
			label: "bgcolor X",
			type: "number",
			default: 4.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "bgcolorY",
			label: "bgcolor Y",
			type: "number",
			default: 0.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "bgcolorZ",
			label: "bgcolor Z",
			type: "number",
			default: 0.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
		{
			key: "bgcolorW",
			label: "bgcolor W",
			type: "number",
			default: 0.0,
			min: -1,
			max: 1,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-rectangle",
		buildUniforms: ({ transitionParams }) => ({
			bgcolorX: transitionParams.bgcolorX as number,
			bgcolorY: transitionParams.bgcolorY as number,
			bgcolorZ: transitionParams.bgcolorZ as number,
			bgcolorW: transitionParams.bgcolorW as number,
		}),
	},
};
