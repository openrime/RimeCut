import type { TransitionDefinition } from "../types";

export const stereoViewerTransitionDefinition: TransitionDefinition = {
	type: "transition-stereo-viewer",
	name: "Stereo Viewer",
	category: "gl-transitions",
	keywords: ["stereo", "viewer"],
	params: [
		{
			key: "corner_radius",
			label: "corner_radius",
			type: "number",
			default: 0.22,
			min: -10,
			max: 10,
			step: 0.01,
		},
		{
			key: "zoom",
			label: "zoom",
			type: "number",
			default: 0.88,
			min: -10,
			max: 10,
			step: 0.01,
		},
	],
	renderer: {
		shader: "transition-stereo-viewer",
		buildUniforms: ({ transitionParams }) => ({
			corner_radius: transitionParams.corner_radius as number,
			zoom: transitionParams.zoom as number,
		}),
	},
};
