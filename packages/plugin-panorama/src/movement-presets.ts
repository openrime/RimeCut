import type { MovementKey, MovementPreset } from "@rimecut/api";
import { PANORAMA_PRESETS } from "./constants";

function channel(from: number, to: number): MovementKey[] {
	return [
		{ time: 0, value: from, easing: [0.42, 0, 0.58, 1] },
		{ time: 1, value: to },
	];
}

// Shared data constants do not initialize WASM.
const LITTLE_PLANET = PANORAMA_PRESETS["little-planet"];
const WIDE = PANORAMA_PRESETS.wide;

// Lens state is resolved once on insertion; stored ranges remain self-contained.
const rawMovementPresets: readonly MovementPreset[] = [
	{
		id: "panorama.planet-reveal",
		label: "plugin.panorama.movement.planet_reveal",
		category: "plugin.panorama.movement.category.planet",
		duration: 600_000,
		params: {
			"panorama.mode": LITTLE_PLANET.mode,
		},
		channels: {
			"panorama.fov": channel(LITTLE_PLANET.fov, WIDE.fov),
			"panorama.distortion": channel(LITTLE_PLANET.distortion, WIDE.distortion),
			"panorama.pan": channel(LITTLE_PLANET.pan, LITTLE_PLANET.pan),
			"panorama.tilt": channel(LITTLE_PLANET.tilt, 0),
			"panorama.roll": channel(LITTLE_PLANET.roll, LITTLE_PLANET.roll),
		},
	},
	{
		id: "panorama.planet-retreat",
		label: "plugin.panorama.movement.planet_retreat",
		category: "plugin.panorama.movement.category.planet",
		duration: 600_000,
		params: {
			"panorama.mode": LITTLE_PLANET.mode,
		},
		channels: {
			"panorama.fov": channel(WIDE.fov, LITTLE_PLANET.fov),
			"panorama.distortion": channel(WIDE.distortion, LITTLE_PLANET.distortion),
			"panorama.pan": channel(LITTLE_PLANET.pan, LITTLE_PLANET.pan),
			"panorama.tilt": channel(0, LITTLE_PLANET.tilt),
			"panorama.roll": channel(LITTLE_PLANET.roll, LITTLE_PLANET.roll),
		},
	},
	...[1, 2].map(
		(turns): MovementPreset => ({
			id: turns === 1 ? "panorama.orbit" : "panorama.double-orbit",
			label:
				turns === 1
					? "plugin.panorama.movement.orbit"
					: "plugin.panorama.movement.double_orbit",
			category: "plugin.panorama.movement.category.rotation",
			duration: turns === 1 ? 960_000 : 1_440_000,
			params: {},
			relativeChannels: ["panorama.pan"],
			channels: { "panorama.pan": channel(0, 360 * turns) },
		}),
	),
	{
		id: "panorama.sky-flip",
		label: "plugin.panorama.movement.sky_flip",
		category: "plugin.panorama.movement.category.rotation",
		duration: 600_000,
		params: {},
		relativeChannels: ["panorama.tilt", "panorama.roll"],
		channels: {
			"panorama.tilt": channel(0, 180),
			"panorama.roll": channel(0, 180),
		},
	},
];

export const panoramaMovementPresets: readonly MovementPreset[] =
	rawMovementPresets.map((preset) => {
		const slug = preset.id.replace(/^panorama\./, "");
		return {
			...preset,
			previewVideo: `/movements/${slug}/preview.mp4`,
			thumbnail: `/movements/${slug}/poster.webp`,
		};
	});
