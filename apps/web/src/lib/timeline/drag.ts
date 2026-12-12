import type { MaskableElement, VisualElement } from "./types";
import type { ParamValues } from "@/lib/params";
import type { MovementPreset } from "@rimecut/api";

interface BaseDragData {
	id: string;
	name: string;
}

export interface MediaDragData extends BaseDragData {
	type: "media";
	mediaType: "image" | "video" | "audio";
	targetElementTypes?: MaskableElement["type"][];
}

export interface TextDragData extends BaseDragData {
	type: "text";
	content: string;
}

export interface StickerDragData extends BaseDragData {
	type: "sticker";
	stickerId: string;
}

export interface GaugeDragData extends BaseDragData {
	type: "gauge";
	gaugeId: string;
	/** Catalog labelKey persisted as the element name (locale-safe). */
	labelKey?: string;
	bindings?: Record<string, string>;
	sourceElementId?: string;
	mediaId?: string;
}

export interface GraphicDragData extends BaseDragData {
	type: "graphic";
	definitionId: string;
	params: Partial<ParamValues>;
}

export interface EffectDragData extends BaseDragData {
	type: "effect";
	effectType: string;
	targetElementTypes: VisualElement["type"][];
}

export interface MovementDragData extends BaseDragData {
	type: "movement";
	preset: MovementPreset;
	targetElementTypes?: "video"[];
}

export type TimelineDragData =
	| MediaDragData
	| TextDragData
	| StickerDragData
	| GaugeDragData
	| GraphicDragData
	| EffectDragData
	| MovementDragData;
