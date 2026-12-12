import type { EffectDefinition } from "../types";
import { hexColorToUniform } from "../types";

export const channelSlideEffectDefinition: EffectDefinition = {
	type: "effect-channel-slide",
	name: "Channel Slide",
	category: "color",
	keywords: ["channel", "slide"],
	params: [
		{
			key: "reflection",
			label: "reflection",
			type: "number",
			default: 0.0,
			min: 0,
			max: 1,
			step: 1,
		},
		{
			key: "slideAmt",
			label: "slide amount",
			type: "color",
			default: "#ffffff",
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-channel-slide",
				uniforms: ({ effectParams }) => ({
					reflection: effectParams.reflection as number,
					slideAmt: hexColorToUniform(effectParams.slideAmt as string),
				}),
			},
		],
	},
};
