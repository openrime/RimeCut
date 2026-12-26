export const BACKGROUND_BLUR_INTENSITY_PRESETS: Array<{
	label: string;
	labelKey:
		| "assets.settings.background.blur_light"
		| "assets.settings.background.blur_medium"
		| "assets.settings.background.blur_heavy";
	value: number;
}> = [
	{
		label: "Light",
		labelKey: "assets.settings.background.blur_light",
		value: 100,
	},
	{
		label: "Medium",
		labelKey: "assets.settings.background.blur_medium",
		value: 200,
	},
	{
		label: "Heavy",
		labelKey: "assets.settings.background.blur_heavy",
		value: 500,
	},
] as const;

export const DEFAULT_BACKGROUND_BLUR_INTENSITY = 10;
