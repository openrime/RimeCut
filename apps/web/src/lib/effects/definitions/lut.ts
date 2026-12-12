import type { EffectDefinition } from "../types";

export const lutEffectDefinition: EffectDefinition = {
	type: "effect-lut",
	name: "LUT",
	category: "color",
	keywords: ["lut", "lookup", "color", "grading", "3dlut", "hald"],
	params: [
		{
			key: "lutFile",
			label: "LUT file",
			type: "file",
			default: "/effects/luts/Apple/Apple Intense.png",
			accept: "image/png",
		},
		{
			key: "lutAssetId",
			label: "Cube LUT asset ID",
			type: "text",
			default: "",
		},
		{
			key: "lutFormat",
			label: "LUT format",
			type: "select",
			default: "png-2d",
			options: [
				{ value: "png-2d", label: "PNG 2D" },
				{ value: "cube-3d", label: "Cube 3D" },
			],
		},
		{
			key: "intensity",
			label: "intensity",
			type: "number",
			default: 1.0,
			min: 0.0,
			max: 1.0,
			step: 0.01,
		},
	],
	renderer: {
		passes: [
			{
				shader: "effect-lut",
				uniforms: ({ effectParams }) => ({
					intensity: effectParams.intensity as number,
				}),
			},
		],
		buildPasses: ({ effectParams }) => {
			if (effectParams.lutFormat === "cube-3d") {
				const assetId = effectParams.lutAssetId;
				if (typeof assetId !== "string" || !assetId.startsWith("lut-"))
					throw new Error("Cube LUT effect has no project asset ID");
				return [
					{
						shader: "effect-lut-3d",
						uniforms: { intensity: effectParams.intensity as number },
						lut3dAssetId: `lut3d:${assetId}`,
					},
				];
			}
			return [
				{
					shader: "effect-lut",
					uniforms: { intensity: effectParams.intensity as number },
					auxTextureId: `aux:${effectParams.lutFile as string}`,
				},
			];
		},
	},
};
