import type { AnimationPath, ElementAnimations } from "@/lib/animation/types";
import type { TimelineTrack, TimelineElement } from "@/lib/timeline";
import { getElementKeyframes } from "@/lib/animation";
import { getKeyframableParamKeys } from "@/lib/params/registry";
import {
	parseMaskParamPath,
	parseMaskPointParamKey,
} from "@/lib/animation/mask-param-channel";
import { getT } from "@/lib/i18n";
import { KEYFRAME_LANE_HEIGHT_PX } from "./layout";

export interface ExpandedRow {
	propertyPath: AnimationPath;
	label: string;
}

export interface PropertyLabelTranslators {
	tPanels?: (key: string, values?: Record<string, unknown>) => string;
	tParams?: (key: string, values?: Record<string, unknown>) => string;
}

interface PropertyGroupDefinition {
	matchesPath: (path: AnimationPath) => boolean;
}

const PROPERTY_GROUPS: PropertyGroupDefinition[] = [
	{
		matchesPath: (path) => path.startsWith("transform.") || path === "opacity",
	},
	{ matchesPath: (path) => path === "volume" || path === "color" },
	{ matchesPath: (path) => path === "retime.speed" },
	{ matchesPath: (path) => path.startsWith("background.") },
	{ matchesPath: (path) => path.startsWith("params.") },
	{ matchesPath: (path) => path.startsWith("effects.") },
	{
		matchesPath: (path) => parseMaskParamPath({ propertyPath: path }) !== null,
	},
	{ matchesPath: (path) => getKeyframableParamKeys().has(path) },
];

const PROPERTY_LABELS: Partial<
	Record<string, { key: string; fallback: string }>
> = {
	"transform.positionX": {
		key: "timeline.property_labels.transform_position_x",
		fallback: "Position X",
	},
	"transform.positionY": {
		key: "timeline.property_labels.transform_position_y",
		fallback: "Position Y",
	},
	"transform.scaleX": {
		key: "timeline.property_labels.transform_scale_x",
		fallback: "Scale X",
	},
	"transform.scaleY": {
		key: "timeline.property_labels.transform_scale_y",
		fallback: "Scale Y",
	},
	"transform.rotate": {
		key: "timeline.property_labels.transform_rotate",
		fallback: "Rotation",
	},
	opacity: {
		key: "timeline.property_labels.opacity",
		fallback: "Opacity",
	},
	volume: {
		key: "timeline.property_labels.volume",
		fallback: "Volume",
	},
	color: {
		key: "timeline.property_labels.color",
		fallback: "Color",
	},
	"retime.speed": {
		key: "timeline.property_labels.retime_speed",
		fallback: "Speed",
	},
	"background.color": {
		key: "timeline.property_labels.background_color",
		fallback: "BG Color",
	},
	"background.paddingX": {
		key: "timeline.property_labels.background_padding_x",
		fallback: "BG Pad X",
	},
	"background.paddingY": {
		key: "timeline.property_labels.background_padding_y",
		fallback: "BG Pad Y",
	},
	"background.offsetX": {
		key: "timeline.property_labels.background_offset_x",
		fallback: "BG Offset X",
	},
	"background.offsetY": {
		key: "timeline.property_labels.background_offset_y",
		fallback: "BG Offset Y",
	},
	"background.cornerRadius": {
		key: "timeline.property_labels.background_corner_radius",
		fallback: "Corner Radius",
	},
};

const MASK_PARAM_FALLBACK_LABELS: Record<string, string> = {
	centerX: "Position X",
	centerY: "Position Y",
	width: "Width",
	height: "Height",
	rotation: "Rotation",
	scale: "Scale",
	feather: "Feather",
	strokeWidth: "Stroke width",
	fontSize: "Font size",
	letterSpacing: "Letter spacing",
	lineHeight: "Line height",
};

function translatePanelLabel(
	translators: PropertyLabelTranslators | undefined,
	key: string,
	fallback: string,
	values?: Record<string, unknown>,
): string {
	const fullKey = `editor.panels.${key}`;
	const result = translators?.tPanels
		? translators.tPanels(key, values)
		: getT()(fullKey, values);
	if (result === key || result === fullKey) return fallback;
	return result;
}

function translateParamKey(
	translators: PropertyLabelTranslators | undefined,
	paramKey: string,
): string {
	const fullKey = `editor.params.${paramKey}`;
	const result = translators?.tParams
		? translators.tParams(paramKey)
		: getT()(fullKey);
	if (result === paramKey || result === fullKey) return paramKey;
	return result;
}

export function getPropertyLabel(
	path: AnimationPath,
	translators?: PropertyLabelTranslators,
): string {
	const entry = PROPERTY_LABELS[path];
	if (entry) {
		return translatePanelLabel(translators, entry.key, entry.fallback);
	}
	const maskTarget = parseMaskParamPath({ propertyPath: path });
	if (maskTarget) {
		const point = parseMaskPointParamKey(maskTarget.paramKey);
		if (point) {
			return translatePanelLabel(
				translators,
				"timeline.property_labels.mask_point",
				`Mask point ${point.pointId} ${point.component}`,
				{ pointId: point.pointId, component: point.component },
			);
		}
		const fallbackParam = MASK_PARAM_FALLBACK_LABELS[maskTarget.paramKey];
		if (fallbackParam) {
			return translatePanelLabel(
				translators,
				`timeline.property_labels.mask_${maskTarget.paramKey}`,
				`Mask ${fallbackParam}`,
			);
		}
		return translatePanelLabel(
			translators,
			"timeline.property_labels.mask_param",
			`Mask ${maskTarget.paramKey}`,
			{ param: maskTarget.paramKey },
		);
	}
	if (path.startsWith("params.")) {
		return translateParamKey(translators, path.slice("params.".length));
	}
	if (path.startsWith("effects.")) {
		const parts = path.split(".");
		return translateParamKey(translators, parts[parts.length - 1]);
	}
	// Plugin params: "panorama.fov" → "FOV", "gyro.smoothness" → "Smoothness"
	const dotIndex = path.lastIndexOf(".");
	if (dotIndex >= 0) {
		const key = path.slice(dotIndex + 1);
		return key.charAt(0).toUpperCase() + key.slice(1);
	}
	return path;
}

export function getExpandedRows({
	animations,
	element,
	translators,
}: {
	animations?: ElementAnimations;
	element?: TimelineElement;
	translators?: PropertyLabelTranslators;
}): ExpandedRow[] {
	const keyframes = getElementKeyframes({ animations, element });
	const propertyPaths = [...new Set(keyframes.map((kf) => kf.propertyPath))];
	if (propertyPaths.length === 0) return [];

	const rows: ExpandedRow[] = [];

	for (const group of PROPERTY_GROUPS) {
		const groupPaths = propertyPaths.filter((path) => group.matchesPath(path));
		for (const path of groupPaths) {
			rows.push({
				propertyPath: path,
				label: getPropertyLabel(path, translators),
			});
		}
	}

	return rows;
}

export function getExpansionHeight({ rows }: { rows: ExpandedRow[] }): number {
	return rows.length * KEYFRAME_LANE_HEIGHT_PX;
}

export function computeTrackExpansionHeight({
	track,
	expandedElementIds,
}: {
	track: TimelineTrack;
	expandedElementIds: Set<string>;
}): number {
	let maxHeight = 0;
	for (const element of track.elements) {
		if (!expandedElementIds.has(element.id)) continue;
		const rows = getExpandedRows({ element });
		maxHeight = Math.max(maxHeight, getExpansionHeight({ rows }));
	}
	return maxHeight;
}

export function getTrackExpandedRows({
	track,
	expandedElementIds,
}: {
	track: TimelineTrack;
	expandedElementIds: Set<string>;
}): ExpandedRow[] {
	let maxHeight = 0;
	let maxRows: ExpandedRow[] = [];

	for (const element of track.elements) {
		if (!expandedElementIds.has(element.id)) continue;
		const rows = getExpandedRows({ element });
		const height = getExpansionHeight({ rows });
		if (height > maxHeight) {
			maxHeight = height;
			maxRows = rows;
		}
	}

	return maxRows;
}
