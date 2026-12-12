import type {
	CurveHandle,
	ElementAnimations,
	ScalarSegmentType,
	TangentMode,
} from "@/lib/animation/types";
import type { TextAnimationConfig } from "@/lib/animation/text-animation";
import type { Effect } from "@/lib/effects/types";
import type { Mask } from "@/lib/masks/types";
import type { ParamValues } from "@/lib/params";
import type { MediaTime } from "@/lib/wasm";
import type { MovementRange } from "@rimecut/api";

export type ElementRef = {
	trackId: string;
	elementId: string;
};

// RimeCut-specific: transition references
export type TransitionRef = {
	trackId: string;
	transitionId: string;
};

// RimeCut-specific: track-level transitions
export interface TrackTransition {
	id: string;
	type: string;
	duration: number;
	params: ParamValues;
	enabled: boolean;
	elementAId: string;
	elementBId: string;
}

export interface Bookmark {
	time: MediaTime;
	note?: string;
	color?: string;
	duration?: MediaTime;
}

export interface TScene {
	id: string;
	name: string;
	isMain: boolean;
	order?: number;
	tracks: SceneTracks;
	bookmarks: Bookmark[];
	createdAt: Date;
	updatedAt: Date;
	templateMeta?: import("@/lib/templates/types").TemplateMeta;
}

export type TrackType = "video" | "text" | "audio" | "graphic" | "effect";

interface BaseTrack {
	id: string;
	name: string;
}

export interface VideoTrack extends BaseTrack {
	type: "video";
	elements: (VideoElement | ImageElement | TemplateClipElement)[];
	transitions?: TrackTransition[];
	muted: boolean;
	hidden: boolean;
}

export interface TextTrack extends BaseTrack {
	type: "text";
	elements: TextElement[];
	hidden: boolean;
}

export interface AudioTrack extends BaseTrack {
	type: "audio";
	elements: AudioElement[];
	muted: boolean;
}

export interface GraphicTrack extends BaseTrack {
	type: "graphic";
	elements: (StickerElement | GraphicElement | GaugeElement)[];
	hidden: boolean;
}

export interface EffectTrack extends BaseTrack {
	type: "effect";
	elements: EffectElement[];
	hidden: boolean;
}

export type TimelineTrack =
	| VideoTrack
	| TextTrack
	| AudioTrack
	| GraphicTrack
	| EffectTrack;

export type OverlayTrack = VideoTrack | TextTrack | GraphicTrack | EffectTrack;

export interface SceneTracks {
	overlay: OverlayTrack[];
	main: VideoTrack;
	audio: AudioTrack[];
}

export interface ConstantRetimeConfig {
	mode?: "constant";
	rate: number;
	maintainPitch?: boolean;
}

export interface RetimeSpeedPoint {
	id: string;
	sourceTime: MediaTime;
	rate: number;
	segmentToNext: ScalarSegmentType;
	tangentMode: TangentMode;
	leftHandle?: CurveHandle;
	rightHandle?: CurveHandle;
}

export interface CurveRetimeConfig {
	mode: "curve";
	points: RetimeSpeedPoint[];
	maintainPitch?: boolean;
}

export type RetimeConfig = ConstantRetimeConfig | CurveRetimeConfig;

interface BaseAudioElement extends BaseTimelineElement {
	type: "audio";
	buffer?: AudioBuffer;
	retime?: RetimeConfig;
}

export interface UploadAudioElement extends BaseAudioElement {
	sourceType: "upload";
	mediaId: string;
}

export interface LibraryAudioElement extends BaseAudioElement {
	sourceType: "library";
	sourceUrl: string;
}

export type AudioElement = UploadAudioElement | LibraryAudioElement;

interface BaseTimelineElement {
	id: string;
	name: string;
	duration: MediaTime;
	startTime: MediaTime;
	trimStart: MediaTime;
	trimEnd: MediaTime;
	sourceDuration?: MediaTime;
	animations?: ElementAnimations;
	params: ParamValues;
}

export interface VideoElement extends BaseTimelineElement {
	type: "video";
	mediaId: string;
	isSourceAudioEnabled?: boolean;
	hidden?: boolean;
	retime?: RetimeConfig;
	effects?: Effect[];
	masks?: Mask[];
	replaceable?: boolean;
	movements?: MovementRange[];
}

export interface ImageElement extends BaseTimelineElement {
	type: "image";
	mediaId: string;
	hidden?: boolean;
	effects?: Effect[];
	masks?: Mask[];
	replaceable?: boolean;
}

export interface TextElement extends BaseTimelineElement {
	type: "text";
	hidden?: boolean;
	effects?: Effect[];
	textAnimation?: TextAnimationConfig;
	editable?: boolean;
}

export interface StickerElement extends BaseTimelineElement {
	type: "sticker";
	stickerId: string;
	intrinsicWidth?: number;
	intrinsicHeight?: number;
	hidden?: boolean;
	effects?: Effect[];
}

export interface GraphicElement extends BaseTimelineElement {
	type: "graphic";
	definitionId: string;
	hidden?: boolean;
	effects?: Effect[];
	masks?: Mask[];
}

export interface GaugeElement extends BaseTimelineElement {
	type: "gauge";
	/** Gauge catalog entry id ("gauge-speed"), see lib/gauge/gauge-catalog. */
	gaugeId: string;
	/**
	 * A-source anchor (optional): the video element whose telemetry "at this
	 * moment" the gauge displays. Falls back to the nearest main-track video
	 * element covering localTime. B-source gauges skip this mapping.
	 */
	sourceElementId?: string;
	/** A-source telemetry asset. Pure B-source gauges may omit this. */
	mediaId?: string;
	/** Input slot -> channel id bindings ("value" -> "speed"). */
	bindings: Record<string, string>;
	/** Instance-level prop overrides per catalog contract (dp, displayUnit...). */
	props?: Record<string, string | number | boolean>;
	/** Unit system used for display conversion. */
	unitSystem: "metric" | "imperial";
	hidden?: boolean;
	effects?: Effect[];
}

export interface EffectElement extends BaseTimelineElement {
	type: "effect";
	effectType: string;
	masks?: Mask[];
}

export interface TemplateClipElement extends BaseTimelineElement {
	type: "template-clip";
	templateId: string;
	templateScene: TScene;
	templateMeta: {
		name: string;
		thumbnail: string;
		editableTexts: Array<{
			elementId: string;
			name: string;
			currentText: string;
		}>;
		replaceableMedia: Array<{
			elementId: string;
			name: string;
			type: "video" | "image";
			currentAsset: string;
		}>;
	};
	textOverrides: Record<string, string>;
	mediaOverrides: Record<string, string>;
	mediaTrimStartOverrides?: Record<string, MediaTime>;
	hidden?: boolean;
}

export type ElementUpdatePatch = { params?: Partial<ParamValues> };

export type TimelineElement =
	| AudioElement
	| VideoElement
	| ImageElement
	| TextElement
	| StickerElement
	| GraphicElement
	| GaugeElement
	| EffectElement
	| TemplateClipElement;

export type ElementType = TimelineElement["type"];

function elementTypes<T extends ElementType[]>(...types: T): T {
	return types;
}

export const MASKABLE_ELEMENT_TYPES = elementTypes(
	"video",
	"image",
	"graphic",
	"effect",
);

export type MaskableElement = Extract<
	TimelineElement,
	{ type: (typeof MASKABLE_ELEMENT_TYPES)[number] }
>;

export const RETIMABLE_ELEMENT_TYPES = elementTypes("video", "audio");

export type RetimableElement = Extract<
	TimelineElement,
	{ type: (typeof RETIMABLE_ELEMENT_TYPES)[number] }
>;

export const VISUAL_ELEMENT_TYPES = elementTypes(
	"video",
	"image",
	"text",
	"sticker",
	"gauge",
	"graphic",
);

export type VisualElement = Extract<
	TimelineElement,
	{ type: (typeof VISUAL_ELEMENT_TYPES)[number] }
>;

export type CreateUploadAudioElement = Omit<UploadAudioElement, "id">;
export type CreateLibraryAudioElement = Omit<LibraryAudioElement, "id">;
export type CreateAudioElement =
	| CreateUploadAudioElement
	| CreateLibraryAudioElement;
export type CreateVideoElement = Omit<VideoElement, "id">;
export type CreateImageElement = Omit<ImageElement, "id">;
export type CreateTextElement = Omit<TextElement, "id">;
export type CreateStickerElement = Omit<StickerElement, "id">;
export type CreateGraphicElement = Omit<GraphicElement, "id">;
export type CreateGaugeElement = Omit<GaugeElement, "id">;
export type CreateEffectElement = Omit<EffectElement, "id">;
export type CreateTemplateClipElement = Omit<TemplateClipElement, "id">;
export type CreateTimelineElement =
	| CreateAudioElement
	| CreateVideoElement
	| CreateImageElement
	| CreateTextElement
	| CreateStickerElement
	| CreateGraphicElement
	| CreateGaugeElement
	| CreateEffectElement
	| CreateTemplateClipElement;

export interface ElementDragState {
	isDragging: boolean;
	elementId: string | null;
	dragElementIds: string[];
	dragTimeOffsets: Record<string, MediaTime>;
	trackId: string | null;
	startMouseX: number;
	startMouseY: number;
	startElementTime: MediaTime;
	clickOffsetTime: MediaTime;
	currentTime: MediaTime;
	currentMouseY: number;
}

export type ElementDragView =
	| { readonly kind: "idle" }
	| {
			readonly kind: "dragging";
			readonly anchorElementId: string;
			readonly trackId: string;
			readonly memberTimeOffsets: ReadonlyMap<string, MediaTime>;
			readonly startMouseX: number;
			readonly startMouseY: number;
			readonly startElementTime: MediaTime;
			readonly clickOffsetTime: MediaTime;
			readonly currentTime: MediaTime;
			readonly currentMouseX: number;
			readonly currentMouseY: number;
			readonly dropTarget: DropTarget | null;
	  };

export interface DropTarget {
	trackIndex: number;
	isNewTrack: boolean;
	insertPosition: "above" | "below" | null;
	xPosition: MediaTime;
	targetElement: { elementId: string; trackId: string } | null;
}

export interface ComputeDropTargetParams {
	elementType: ElementType;
	mouseX: number;
	mouseY: number;
	tracks: SceneTracks;
	playheadTime: MediaTime;
	isExternalDrop: boolean;
	elementDuration: MediaTime;
	pixelsPerSecond: number;
	zoomLevel: number;
	verticalDragDirection?: "up" | "down" | null;
	startTimeOverride?: MediaTime;
	excludeElementId?: string;
	targetElementTypes?: string[];
}

export interface ClipboardItem {
	trackId: string;
	trackType: TrackType;
	element: CreateTimelineElement;
}
