import type { AnimationPath, ElementAnimations } from "@/lib/animation/types";
import type { TimelineTrack, TimelineElement } from "@/lib/timeline";
import { getElementKeyframes } from "@/lib/animation";
import { getKeyframableParamKeys } from "@/lib/params/registry";
import {
	parseMaskParamPath,
	parseMaskPointParamKey,
} from "@/lib/animation/mask-param-channel";
import { KEYFRAME_LANE_HEIGHT_PX } from "./layout";

export interface ExpandedRow {
	propertyPath: AnimationPath;
	label: string;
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

const PROPERTY_LABELS: Partial<Record<string, string>> = {
	"transform.positionX": "Position X",
	"transform.positionY": "Position Y",
	"transform.scaleX": "Scale X",
	"transform.scaleY": "Scale Y",
	"transform.rotate": "Rotation",
	opacity: "Opacity",
	volume: "Volume",
	color: "Color",
	"retime.speed": "Speed",
	"background.color": "BG Color",
	"background.paddingX": "BG Pad X",
	"background.paddingY": "BG Pad Y",
	"background.offsetX": "BG Offset X",
	"background.offsetY": "BG Offset Y",
	"background.cornerRadius": "Corner Radius",
};

export function getPropertyLabel(path: AnimationPath): string {
	if (PROPERTY_LABELS[path]) return PROPERTY_LABELS[path];
	const maskTarget = parseMaskParamPath({ propertyPath: path });
	if (maskTarget) {
		const point = parseMaskPointParamKey(maskTarget.paramKey);
		if (point) return `Mask point ${point.pointId} ${point.component}`;
		const labels: Record<string, string> = {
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
		return `Mask ${labels[maskTarget.paramKey]}`;
	}
	if (path.startsWith("params.")) return path.slice("params.".length);
	if (path.startsWith("effects.")) {
		const parts = path.split(".");
		return parts[parts.length - 1];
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
}: {
	animations?: ElementAnimations;
	element?: TimelineElement;
}): ExpandedRow[] {
	const keyframes = getElementKeyframes({ animations, element });
	const propertyPaths = [...new Set(keyframes.map((kf) => kf.propertyPath))];
	if (propertyPaths.length === 0) return [];

	const rows: ExpandedRow[] = [];

	for (const group of PROPERTY_GROUPS) {
		const groupPaths = propertyPaths.filter((path) => group.matchesPath(path));
		for (const path of groupPaths) {
			rows.push({ propertyPath: path, label: getPropertyLabel(path) });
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
