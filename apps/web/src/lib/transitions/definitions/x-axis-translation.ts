import type { TransitionDefinition } from "../types";

export const xAxisTranslationTransitionDefinition: TransitionDefinition = {
	type: "transition-x-axis-translation",
	name: "X Axis Translation",
	category: "gl-transitions",
	keywords: ["axis", "translation"],
	params: [],
	renderer: {
		shader: "transition-x-axis-translation",
	},
};
