import type { EffectDefinition } from "../types";

export const exposureAdjustEffectDefinition: EffectDefinition = {
	type: "effect-exposure-adjust",
	name: "Exposure Adjust",
	category: "color",
	keywords: ["exposure", "adjust"],
	discoverable: false,
	params: [
		{
			key: "inputEV",
			label: "inputEV",
			type: "number",
			default: 0.5,
			min: -10.0,
			max: 10.0,
			step: 0.2,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-exposure-adjust",
				uniforms: ({ effectParams }) => ({
					inputEV: effectParams.inputEV as number,
				}),
			},
		],
	},
};
