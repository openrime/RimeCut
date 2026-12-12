import type { TransitionDefinition } from "../types";

export const tilesWaveTransitionDefinition: TransitionDefinition = {
	type: "transition-tiles-wave",
	name: "Tiles Wave",
	category: "gl-transitions",
	keywords: ["tiles", "wave"],
	params: [
		{
			key: "flipX",
			label: "flipX",
			type: "number",
			default: 1.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "flipY",
			label: "flipY",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "tileCountX",
			label: "tileCount X",
			type: "number",
			default: 2.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
		{
			key: "tileCountY",
			label: "tileCount Y",
			type: "number",
			default: 8.0,
			min: -10,
			max: 10,
			step: 0.1,
		},
	],
	renderer: {
		shader: "transition-tiles-wave",
		buildUniforms: ({ transitionParams }) => ({
			flipX: transitionParams.flipX as number,
			flipY: transitionParams.flipY as number,
			tileCountX: transitionParams.tileCountX as number,
			tileCountY: transitionParams.tileCountY as number,
		}),
	},
};
