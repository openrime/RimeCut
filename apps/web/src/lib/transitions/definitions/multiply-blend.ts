import type { TransitionDefinition } from "../types";

export const multiplyBlendTransitionDefinition: TransitionDefinition = {
	type: "transition-multiply-blend",
	name: "Multiply Blend",
	category: "gl-transitions",
	keywords: ["multiply", "blend"],
	params: [],
	renderer: {
		shader: "transition-multiply-blend",
	},
};
