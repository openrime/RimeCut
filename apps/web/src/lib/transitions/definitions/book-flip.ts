import type { TransitionDefinition } from "../types";

export const bookFlipTransitionDefinition: TransitionDefinition = {
	type: "transition-book-flip",
	name: "Book Flip",
	category: "gl-transitions",
	keywords: ["book", "flip"],
	params: [],
	renderer: {
		shader: "transition-book-flip",
	},
};
