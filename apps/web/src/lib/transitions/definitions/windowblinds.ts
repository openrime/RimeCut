import type { TransitionDefinition } from "../types";

export const windowblindsTransitionDefinition: TransitionDefinition = {
	type: "transition-windowblinds",
	name: "Windowblinds",
	category: "gl-transitions",
	keywords: ["windowblinds"],
	params: [],
	renderer: {
		shader: "transition-windowblinds",
	},
};
