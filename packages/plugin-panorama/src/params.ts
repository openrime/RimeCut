import type { PluginParamDefinition } from "@rimecut/api";
import { DEFAULT_PANORAMA_MODE, PANORAMA_MODE_DEFAULTS } from "./constants";
import { getAvailableStitchModes } from "./stitch-mode-availability";
import {
	getStitchModeLabel,
	getStitchProviderEntries,
} from "./stitch-providers";

export const panoramaElementParams: PluginParamDefinition[] = [
	{
		key: "panorama.mode",
		label: "plugin.panorama.params.mode",
		type: "select",
		default: DEFAULT_PANORAMA_MODE,
		keyframable: false,
		options: [
			{ value: "little-planet", label: "plugin.panorama.mode.little_planet" },
			{ value: "erp", label: "plugin.panorama.mode.erp" },
			{ value: "avm", label: "plugin.panorama.mode.avm" },
		],
	},
	{
		key: "panorama.stitchMode",
		label: "plugin.panorama.params.stitch_mode",
		type: "select",
		default: "direct",
		keyframable: false,
	},
	{
		key: "panorama.fov",
		label: "plugin.panorama.params.fov",
		type: "number",
		default: PANORAMA_MODE_DEFAULTS[DEFAULT_PANORAMA_MODE].fov,
		min: 1,
		max: 359,
		step: 0.1,
		keyframable: true,
	},

	{
		key: "panorama.avmDistance",
		label: "plugin.panorama.params.avm_distance",
		type: "number",
		default: PANORAMA_MODE_DEFAULTS[DEFAULT_PANORAMA_MODE].avmDistance,
		min: 1,
		max: 8,
		step: 0.1,
		keyframable: true,
	},
	{
		key: "panorama.distortion",
		label: "plugin.panorama.params.distortion",
		type: "number",
		default: PANORAMA_MODE_DEFAULTS[DEFAULT_PANORAMA_MODE].distortion,
		min: 0,
		max: 1,
		step: 0.01,
		keyframable: true,
	},
	{
		key: "panorama.pan",
		label: "plugin.panorama.params.pan",
		type: "number",
		default: PANORAMA_MODE_DEFAULTS[DEFAULT_PANORAMA_MODE].pan,
		// Intentionally unbounded — a multi-turn keyframe animation stores
		// the raw signed angle (e.g. `pan = 720°` as the end key of a
		// two-turn CW pan). The shader takes it mod 360° at render time.
		// Any `min` / `max` here would clamp on the keyframe write path
		// (`coerceParamValue` in the upsert command) and silently kill the
		// animation.
		step: 1,
		keyframable: true,
	},
	{
		key: "panorama.tilt",
		label: "plugin.panorama.params.tilt",
		type: "number",
		default: PANORAMA_MODE_DEFAULTS[DEFAULT_PANORAMA_MODE].tilt,
		// Preserve cumulative turns; the output rotation has period 360 degrees.
		step: 1,
		keyframable: true,
	},
	{
		key: "panorama.roll",
		label: "plugin.panorama.params.roll",
		type: "number",
		default: PANORAMA_MODE_DEFAULTS[DEFAULT_PANORAMA_MODE].roll,
		// Unbounded; period 360°.
		step: 1,
		keyframable: true,
	},
	{
		key: "panorama.spatialAudio.enabled",
		label: "plugin.panorama.params.spatial_audio.enabled",
		type: "boolean",
		default: false,
		// Toggling mid-play switches decode pipeline (default 2ch downmix ↔
		// plugin AmbiX decoder), so keep it static — animation-driven flips
		// would race with the AudioManager's disposeSinks lifecycle.
		keyframable: false,
	},
	{
		key: "panorama.spatialAudio.output",
		label: "plugin.panorama.params.spatial_audio.output",
		type: "select",
		default: "stereo",
		keyframable: false,
		options: [
			{ value: "stereo", label: "plugin.panorama.output.stereo" },
			{ value: "binaural", label: "plugin.panorama.output.binaural" },
		],
	},
];

export function buildPanoramaElementParams(): PluginParamDefinition[] {
	const base = panoramaElementParams.map((param) =>
		param.key === "panorama.stitchMode"
			? {
					...param,
					options: getAvailableStitchModes().map((value) => ({
						value,
						label: getStitchModeLabel(value),
					})),
				}
			: param,
	);
	// Provider-owned settings from every registered provider; a build with a
	// single provider behaves exactly as before. Duplicate keys keep the first
	// declaration so loading two providers cannot emit the same switch twice.
	const seen = new Set<string>();
	const providerParams: PluginParamDefinition[] = [];
	for (const { provider } of getStitchProviderEntries()) {
		for (const setting of provider.settings ?? []) {
			if (seen.has(setting.key)) continue;
			seen.add(setting.key);
			providerParams.push({
				key: setting.key,
				label: setting.label,
				type: setting.type,
				default: setting.default,
				keyframable: false,
				...(setting.type === "select" ? { options: [...setting.options] } : {}),
			});
		}
	}
	return [...base, ...providerParams];
}
