import { DEFAULT_MOTION_ATTITUDE_PROPS } from "@/lib/gauge/motion-attitude";
import { DEFAULT_NEW_ELEMENT_DURATION } from "@/lib/timeline/creation";
import {
	MASKABLE_ELEMENT_TYPES,
	RETIMABLE_ELEMENT_TYPES,
	VISUAL_ELEMENT_TYPES,
	type CreateEffectElement,
	type CreateGraphicElement,
	type CreateTimelineElement,
	type CreateVideoElement,
	type CreateImageElement,
	type CreateGaugeElement,
	type CreateStickerElement,
	type CreateUploadAudioElement,
	type CreateLibraryAudioElement,
	type TextElement,
	type SceneTracks,
	type TimelineElement,
	type AudioElement,
	type VideoElement,
	type ImageElement,
	type MaskableElement,
	type RetimableElement,
	type VisualElement,
	type UploadAudioElement,
} from "@/lib/timeline";
import { DEFAULTS } from "@/lib/timeline/defaults";
import type { MediaType } from "@/lib/media/types";
import { buildDefaultEffectInstance } from "@/lib/effects";
import { buildDefaultGraphicInstance } from "@/lib/graphics";
import type { ParamValues } from "@/lib/params";
import { capitalizeFirstLetter } from "@/utils/string";
import { type MediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";

export function canElementHaveAudio(
	element: TimelineElement,
): element is AudioElement | VideoElement {
	return element.type === "audio" || element.type === "video";
}

export function isVisualElement(
	element: TimelineElement,
): element is VisualElement {
	return (VISUAL_ELEMENT_TYPES as readonly string[]).includes(element.type);
}

export function isMaskableElement(
	element: TimelineElement,
): element is MaskableElement {
	return (MASKABLE_ELEMENT_TYPES as readonly string[]).includes(element.type);
}

export function isRetimableElement(
	element: TimelineElement,
): element is RetimableElement {
	return (RETIMABLE_ELEMENT_TYPES as readonly string[]).includes(element.type);
}

export function canElementBeHidden(
	element: TimelineElement,
): element is VisualElement {
	return isVisualElement(element);
}

export function hasElementEffects({
	element,
}: {
	element: TimelineElement;
}): boolean {
	return isVisualElement(element) && (element.effects?.length ?? 0) > 0;
}

export function hasMediaId(
	element: TimelineElement,
): element is UploadAudioElement | VideoElement | ImageElement {
	return "mediaId" in element;
}

export function requiresMediaId({
	element,
}: {
	element: CreateTimelineElement;
}): boolean {
	return (
		element.type === "video" ||
		element.type === "image" ||
		(element.type === "audio" && element.sourceType === "upload")
	);
}

export function buildTextElement({
	raw,
	startTime,
}: {
	raw: Partial<Omit<TextElement, "type" | "id">>;
	startTime: MediaTime;
}): CreateTimelineElement {
	return {
		type: "text",
		name: raw.name ?? DEFAULTS.text.element.name,
		duration: raw.duration ?? DEFAULT_NEW_ELEMENT_DURATION,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		params: { ...DEFAULTS.text.element.params, ...(raw.params ?? {}) },
	};
}

export function buildEffectElement({
	effectType,
	startTime,
	duration,
}: {
	effectType: string;
	startTime: MediaTime;
	duration?: MediaTime;
}): CreateEffectElement {
	const instance = buildDefaultEffectInstance({ effectType });
	return {
		type: "effect",
		name: capitalizeFirstLetter({ string: instance.type }),
		effectType,
		params: instance.params,
		duration: duration ?? DEFAULT_NEW_ELEMENT_DURATION,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
	};
}

export function buildStickerElement({
	stickerId,
	name,
	startTime,
	intrinsicWidth,
	intrinsicHeight,
}: {
	stickerId: string;
	name?: string;
	startTime: MediaTime;
	intrinsicWidth?: number;
	intrinsicHeight?: number;
}): CreateStickerElement {
	const stickerNameFromId =
		stickerId.split(":").slice(1).pop()?.replaceAll("-", " ") ?? stickerId;
	return {
		type: "sticker",
		name: name ?? stickerNameFromId,
		stickerId,
		intrinsicWidth,
		intrinsicHeight,
		duration: DEFAULT_NEW_ELEMENT_DURATION,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		params: {
			"transform.scaleX": DEFAULTS.element.transform.scaleX,
			"transform.scaleY": DEFAULTS.element.transform.scaleY,
			"transform.positionX": DEFAULTS.element.transform.position.x,
			"transform.positionY": DEFAULTS.element.transform.position.y,
			"transform.rotate": DEFAULTS.element.transform.rotate,
			opacity: DEFAULTS.element.opacity,
			blendMode: DEFAULTS.element.blendMode,
		},
	};
}

/** Catalog input-slot bindings; motion attitude has no scalar slots. */
const DEFAULT_GAUGE_BINDINGS: Record<string, Record<string, string>> = {
	"gauge-speed": { value: "speed" },
	"gauge-compass": { value: "heading", fix: "gps-fix" },
	"gauge-grade": { value: "gradient" },
	"metric-big": { value: "speed" },
	"motion-attitude": {},
	"motion-relative": {},
};

export function buildGaugeElement({
	gaugeId,
	name,
	startTime,
	sourceElementId,
	mediaId,
	bindings,
	props,
	unitSystem = "metric",
}: {
	gaugeId: string;
	name?: string;
	startTime: MediaTime;
	sourceElementId?: string;
	mediaId?: string;
	bindings?: Record<string, string>;
	props?: Record<string, string | number | boolean>;
	unitSystem?: "metric" | "imperial";
}): CreateGaugeElement {
	const gaugeNameFromId =
		gaugeId.split("-").slice(1).join("-").replaceAll("-", " ") || gaugeId;
	const resolvedProps =
		gaugeId === "motion-attitude" || gaugeId === "motion-relative"
			? { ...DEFAULT_MOTION_ATTITUDE_PROPS, ...props }
			: props;
	return {
		type: "gauge",
		name: name ?? gaugeNameFromId,
		gaugeId,
		sourceElementId,
		mediaId,
		bindings: bindings ?? DEFAULT_GAUGE_BINDINGS[gaugeId] ?? {},
		props: resolvedProps,
		unitSystem,
		duration: DEFAULT_NEW_ELEMENT_DURATION,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		params: {
			"transform.scaleX": DEFAULTS.element.transform.scaleX,
			"transform.scaleY": DEFAULTS.element.transform.scaleY,
			"transform.positionX": DEFAULTS.element.transform.position.x,
			"transform.positionY": DEFAULTS.element.transform.position.y,
			"transform.rotate": DEFAULTS.element.transform.rotate,
			opacity: DEFAULTS.element.opacity,
			blendMode: DEFAULTS.element.blendMode,
		},
	};
}

export function buildGraphicElement({
	definitionId,
	name,
	startTime,
	params,
}: {
	definitionId: string;
	name?: string;
	startTime: MediaTime;
	params?: Partial<ParamValues>;
}): CreateGraphicElement {
	const instance = buildDefaultGraphicInstance({ definitionId });
	return {
		type: "graphic",
		name: name ?? capitalizeFirstLetter({ string: instance.definitionId }),
		definitionId: instance.definitionId,
		params: {
			...instance.params,
			...(params ?? {}),
			"transform.scaleX": DEFAULTS.element.transform.scaleX,
			"transform.scaleY": DEFAULTS.element.transform.scaleY,
			"transform.positionX": DEFAULTS.element.transform.position.x,
			"transform.positionY": DEFAULTS.element.transform.position.y,
			"transform.rotate": DEFAULTS.element.transform.rotate,
			opacity: DEFAULTS.element.opacity,
			blendMode: DEFAULTS.element.blendMode,
		} as ParamValues,
		duration: DEFAULT_NEW_ELEMENT_DURATION,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
	};
}

function buildVideoElement({
	mediaId,
	name,
	duration,
	startTime,
}: {
	mediaId: string;
	name: string;
	duration: MediaTime;
	startTime: MediaTime;
}): CreateVideoElement {
	return {
		type: "video",
		mediaId,
		name,
		duration,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		sourceDuration: duration,
		isSourceAudioEnabled: true,
		hidden: false,
		params: {
			"transform.scaleX": DEFAULTS.element.transform.scaleX,
			"transform.scaleY": DEFAULTS.element.transform.scaleY,
			"transform.positionX": DEFAULTS.element.transform.position.x,
			"transform.positionY": DEFAULTS.element.transform.position.y,
			"transform.rotate": DEFAULTS.element.transform.rotate,
			opacity: DEFAULTS.element.opacity,
			blendMode: DEFAULTS.element.blendMode,
			volume: DEFAULTS.element.volume,
			muted: false,
		},
	};
}

function buildImageElement({
	mediaId,
	name,
	duration,
	startTime,
}: {
	mediaId: string;
	name: string;
	duration: MediaTime;
	startTime: MediaTime;
}): CreateImageElement {
	return {
		type: "image",
		mediaId,
		name,
		duration,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		hidden: false,
		params: {
			"transform.scaleX": DEFAULTS.element.transform.scaleX,
			"transform.scaleY": DEFAULTS.element.transform.scaleY,
			"transform.positionX": DEFAULTS.element.transform.position.x,
			"transform.positionY": DEFAULTS.element.transform.position.y,
			"transform.rotate": DEFAULTS.element.transform.rotate,
			opacity: DEFAULTS.element.opacity,
			blendMode: DEFAULTS.element.blendMode,
		},
	};
}

function buildUploadAudioElement({
	mediaId,
	name,
	duration,
	startTime,
	buffer,
}: {
	mediaId: string;
	name: string;
	duration: MediaTime;
	startTime: MediaTime;
	buffer?: AudioBuffer;
}): CreateUploadAudioElement {
	const element: CreateUploadAudioElement = {
		type: "audio",
		sourceType: "upload",
		mediaId,
		name,
		duration,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		sourceDuration: duration,
		params: {
			volume: DEFAULTS.element.volume,
			muted: false,
		},
	};
	if (buffer) {
		element.buffer = buffer;
	}
	return element;
}

export function buildElementFromMedia({
	mediaId,
	mediaType,
	name,
	duration,
	startTime,
	buffer,
}: {
	mediaId: string;
	mediaType: MediaType;
	name: string;
	duration: MediaTime;
	startTime: MediaTime;
	buffer?: AudioBuffer;
}): CreateTimelineElement {
	switch (mediaType) {
		case "audio":
			return buildUploadAudioElement({
				mediaId,
				name,
				duration,
				startTime,
				buffer,
			});
		case "video":
			return buildVideoElement({ mediaId, name, duration, startTime });
		case "image":
			return buildImageElement({ mediaId, name, duration, startTime });
	}
}

export function buildLibraryAudioElement({
	sourceUrl,
	name,
	duration,
	startTime,
	buffer,
}: {
	sourceUrl: string;
	name: string;
	duration: MediaTime;
	startTime: MediaTime;
	buffer?: AudioBuffer;
}): CreateLibraryAudioElement {
	const element: CreateLibraryAudioElement = {
		type: "audio",
		sourceType: "library",
		sourceUrl,
		name,
		duration,
		startTime,
		trimStart: ZERO_MEDIA_TIME,
		trimEnd: ZERO_MEDIA_TIME,
		sourceDuration: duration,
		params: {
			volume: DEFAULTS.element.volume,
			muted: false,
		},
	};
	if (buffer) {
		element.buffer = buffer;
	}
	return element;
}

export function getElementsAtTime({
	tracks,
	time,
}: {
	tracks: SceneTracks;
	time: number;
}): { trackId: string; elementId: string }[] {
	const result: { trackId: string; elementId: string }[] = [];
	const orderedTracks = [...tracks.overlay, tracks.main, ...tracks.audio];

	for (const track of orderedTracks) {
		for (const element of track.elements) {
			const elementStart = element.startTime;
			const elementEnd = element.startTime + element.duration;

			if (time > elementStart && time < elementEnd) {
				result.push({ trackId: track.id, elementId: element.id });
			}
		}
	}

	return result;
}

export function getElementFontFamilies({
	tracks,
}: {
	tracks: SceneTracks;
}): string[] {
	const families = new Set<string>();
	for (const track of [...tracks.overlay, tracks.main, ...tracks.audio]) {
		for (const element of track.elements) {
			if (
				element.type === "text" &&
				typeof element.params.fontFamily === "string"
			) {
				families.add(element.params.fontFamily);
			}
			if ("masks" in element) {
				for (const mask of element.masks ?? []) {
					if (mask.type === "text" && mask.params.fontFamily) {
						families.add(mask.params.fontFamily);
					}
				}
			}
		}
	}
	return [...families];
}
