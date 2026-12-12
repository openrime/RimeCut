import type { NormalizedCubicBezier } from "@/lib/animation/types";

export const PRESET_MATCH_TOLERANCE = 0.02;

export interface EasingPreset {
	id: string;
	label: string;
	value: NormalizedCubicBezier;
	isCustom?: boolean;
}

export const BUILTIN_PRESETS: EasingPreset[] = [
	{ id: "smooth", label: "Smooth", value: [0.25, 0.1, 0.25, 1] },
	{ id: "ease-out", label: "Ease out", value: [0, 0, 0.2, 1] },
	{ id: "ease-in", label: "Ease in", value: [0.8, 0, 1, 1] },
	{ id: "ease-in-out", label: "In out", value: [0.4, 0, 0.2, 1] },
	{ id: "pop", label: "Pop", value: [0.175, 0.885, 0.32, 1.275] },
	{ id: "linear", label: "Linear", value: [0, 0, 1, 1] },
	{ id: "spring-gentle", label: "Spring gentle", value: [0.34, 1.56, 0.64, 1] },
	{
		id: "spring-bouncy",
		label: "Spring bouncy",
		value: [0.68, -0.55, 0.27, 1.55],
	},
	{ id: "spring-stiff", label: "Spring stiff", value: [0.15, 1.85, 0.42, 1] },
	{ id: "anticipate", label: "Anticipate", value: [0.36, 0, 0.66, -0.56] },
	{ id: "back-out", label: "Back out", value: [0.34, 1.56, 0.64, 1] },
];
