import type { EffectDefinition } from "../types";

/**
 * Five-control, single-pass grading effect. Controls apply exposure →
 * brightness → contrast → hue → saturation. Uniform keys remain alphabetic:
 *
 *   u.params[0][0] = brightness
 *   u.params[0][1] = contrast
 *   u.params[0][2] = exposure
 *   u.params[0][3] = hue (turns; ±0.5 is ±180°)
 *   u.params[1][0] = saturation (packed slot 4)
 *
 * Zero brightness and hue skip their transforms so legacy three-parameter
 * instances retain their previous pixel output. Defaults are identity.
 */
export const colorAdjustEffectDefinition: EffectDefinition = {
	type: "effect-color-adjust",
	name: "Color Adjust",
	category: "grading",
	keywords: [
		"exposure",
		"brightness",
		"contrast",
		"hue",
		"saturation",
		"adjust",
		"grade",
	],
	params: [
		{
			key: "exposure",
			label: "exposure",
			type: "number",
			default: 0.0,
			min: -5.0,
			max: 5.0,
			step: 0.1,
		},
		{
			key: "brightness",
			label: "brightness",
			type: "number",
			default: 0.0,
			min: -1.0,
			max: 1.0,
			step: 0.02,
		},
		{
			key: "contrast",
			label: "contrast",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 4.0,
			step: 0.02,
		},
		{
			key: "hue",
			label: "hue_turns",
			type: "number",
			default: 0.0,
			min: -0.5,
			max: 0.5,
			step: 0.01,
		},
		{
			key: "saturation",
			label: "saturation",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 2.0,
			step: 0.02,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-color-adjust",
				uniforms: ({ effectParams }) => ({
					brightness: effectParams.brightness as number,
					contrast: effectParams.contrast as number,
					exposure: effectParams.exposure as number,
					hue: effectParams.hue as number,
					saturation: effectParams.saturation as number,
				}),
			},
		],
	},
};
