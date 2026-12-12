import type { TransitionDefinition } from "../types";

export const rectangleCropTransitionDefinition: TransitionDefinition = {
	type: "transition-rectangle-crop",
	name: "Rectangle Crop",
	category: "gl-transitions",
	keywords: ["rectangle", "crop"],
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
		shader: "transition-rectangle-crop",
		buildUniforms: ({ transitionParams }) => ({
			bgcolorX: transitionParams.bgcolorX as number,
			bgcolorY: transitionParams.bgcolorY as number,
			bgcolorZ: transitionParams.bgcolorZ as number,
			bgcolorW: transitionParams.bgcolorW as number,
		}),
	},
};
