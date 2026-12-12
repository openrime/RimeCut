import type { EditorCore } from "@/core";
import type { PublicAnimationAction } from "@/lib/headless/animation-intents";
import type {
	AnimationInterpolation,
	AnimationPath,
	ScalarCurveKeyframePatch,
	SelectedKeyframeRef,
} from "@/lib/animation/types";
import type { ParamValue } from "@/lib/params";
import type {
	CreateTimelineElement,
	ElementRef,
	TrackType,
} from "@/lib/timeline";
import type { MediaTime } from "@/lib/wasm";

export interface ElementClipboardItem {
	readonly trackId: string;
	readonly trackType: TrackType;
	readonly element: CreateTimelineElement;
}

export interface KeyframeClipboardCurvePatch {
	componentKey: string;
	patch: ScalarCurveKeyframePatch;
}

export interface KeyframeClipboardItem {
	propertyPath: AnimationPath;
	timeOffset: MediaTime;
	value: ParamValue;
	interpolation: AnimationInterpolation;
	curvePatches: KeyframeClipboardCurvePatch[];
}

export interface ElementsClipboardEntry {
	type: "elements";
	items: ElementClipboardItem[];
}

export interface KeyframesClipboardEntry {
	type: "keyframes";
	sourceElement: ElementRef;
	items: KeyframeClipboardItem[];
}

export interface ClipboardEntryByType {
	elements: ElementsClipboardEntry;
	keyframes: KeyframesClipboardEntry;
}

export type ClipboardEntry = ClipboardEntryByType[keyof ClipboardEntryByType];
export type ClipboardEntryType = keyof ClipboardEntryByType;

export interface CopyContext {
	editor: EditorCore;
	selectedElements: ElementRef[];
	selectedKeyframes: SelectedKeyframeRef[];
}

export interface AnimationPasteAction {
	readonly kind: "animation-paste";
	readonly trackId: string;
	readonly elementId: string;
	readonly items: Extract<PublicAnimationAction, { action: "paste" }>["items"];
}
export interface ElementsPasteAction {
	readonly kind: "elements-paste";
	readonly time: MediaTime;
	readonly items: readonly ElementClipboardItem[];
}
export interface PasteContext {
	editor: EditorCore;
	selectedElements: ElementRef[];
	selectedKeyframes: SelectedKeyframeRef[];
	time: MediaTime;
}

export interface ClipboardHandler<TType extends ClipboardEntryType> {
	type: TType;
	canCopy(context: CopyContext): boolean;
	copy(context: CopyContext): ClipboardEntryByType[TType] | null;
	paste(
		entry: ClipboardEntryByType[TType],
		context: PasteContext,
	): AnimationPasteAction | ElementsPasteAction | null;
}

export type ClipboardHandlerMap = {
	[TType in ClipboardEntryType]: ClipboardHandler<TType>;
};
