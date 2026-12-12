import type { SelectedKeyframeRef } from "@/lib/animation/types";
import type { ElementRef, TransitionRef } from "@/lib/timeline/types";

export interface SelectedMaskPointSelection {
	trackId: string;
	elementId: string;
	maskId: string;
	pointIds: string[];
}

export interface SelectedMovementSelection extends ElementRef {
	movementId: string;
}

export interface EditorSelectionSnapshot {
	selectedElements: ElementRef[];
	selectedKeyframes: SelectedKeyframeRef[];
	keyframeSelectionAnchor: SelectedKeyframeRef | null;
	selectedMaskPoints: SelectedMaskPointSelection | null;
	selectedTransition: TransitionRef | null;
	selectedMovement?: SelectedMovementSelection;
}

export interface EditorSelectionPatch {
	selectedElements?: ElementRef[];
	selectedKeyframes?: SelectedKeyframeRef[];
	keyframeSelectionAnchor?: SelectedKeyframeRef | null;
	selectedMaskPoints?: SelectedMaskPointSelection | null;
	selectedTransition?: TransitionRef | null;
	selectedMovement?: SelectedMovementSelection | null;
}

export type EditorSelectionKind =
	| "mask-points"
	| "keyframes"
	| "elements"
	| "transition";
