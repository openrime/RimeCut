export type PanoramaMode = "little-planet" | "erp" | "avm";
export type PanoramaPreset =
	| "wide"
	| "ultra-wide"
	| "dewarp"
	| "little-planet"
	| "erp"
	| "avm";

export const PANORAMA_MODE_OPTIONS: Array<{
	value: PanoramaPreset;
	label: string;
}> = [
	{ value: "wide", label: "plugin.panorama.mode.wide" },
	{ value: "ultra-wide", label: "plugin.panorama.mode.ultra_wide" },
	{ value: "little-planet", label: "plugin.panorama.mode.little_planet" },
	{ value: "dewarp", label: "plugin.panorama.mode.dewarp" },
	{ value: "erp", label: "plugin.panorama.mode.erp" },
	{ value: "avm", label: "plugin.panorama.mode.avm" },
];

// H/e calibrated from DJI native controls at 16:9; H remains authored across aspect changes.
export const PANORAMA_PRESETS = {
	wide: {
		mode: "little-planet",
		fov: 142.39687295379153,
		avmDistance: 4,
		distortion: 0.6,
		pan: 0,
		tilt: 0,
		roll: 0,
	},
	"ultra-wide": {
		mode: "little-planet",
		fov: 158.92128505387845,
		avmDistance: 4,
		distortion: 0.5,
		pan: 0,
		tilt: 0,
		roll: 0,
	},
	dewarp: {
		mode: "little-planet",
		fov: 131.45258319794377,
		avmDistance: 4,
		distortion: 0.2,
		pan: 0,
		tilt: 0,
		roll: 0,
	},
	"little-planet": {
		mode: "little-planet",
		fov: 311.26221411633003,
		avmDistance: 4,
		distortion: 1,
		pan: 0,
		tilt: 90,
		roll: 0,
	},
	erp: {
		mode: "erp",
		fov: 360,
		avmDistance: 4,
		distortion: 0,
		pan: 0,
		tilt: 0,
		roll: 0,
	},
	avm: {
		mode: "avm",
		fov: 100,
		avmDistance: 4,
		distortion: 0,
		pan: 0,
		tilt: 30,
		roll: 0,
	},
} satisfies Record<
	PanoramaPreset,
	{
		mode: PanoramaMode;
		fov: number;
		avmDistance: number;
		distortion: number;
		pan: number;
		tilt: number;
		roll: number;
	}
>;

export const PANORAMA_MODE_DEFAULTS = {
	"little-planet": PANORAMA_PRESETS.wide,
	erp: PANORAMA_PRESETS.erp,
	avm: PANORAMA_PRESETS.avm,
};
export const DEFAULT_PANORAMA_MODE: PanoramaMode = "little-planet";
