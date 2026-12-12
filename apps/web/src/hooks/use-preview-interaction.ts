import { useEffect, useReducer, useRef } from "react";
import { useEditor } from "@/hooks/use-editor";
import { useShiftKey } from "@/hooks/use-shift-key";
import { usePreviewViewport } from "@/components/editor/panels/preview/preview-viewport";
import type { SnapLine } from "@/lib/preview/preview-snap";
import { registerCanceller } from "@/lib/cancel-interaction";
import {
	PreviewInteractionController,
	type PreviewInteractionDeps,
	type PreviewInteractionDepsRef,
} from "@/lib/preview/controllers/preview-interaction-controller";

export type OnSnapLinesChange = (lines: SnapLine[]) => void;

export function usePreviewInteraction({
	onSnapLinesChange,
	isDefaultMode = true,
	isTextEditingEnabled = isDefaultMode,
}: {
	onSnapLinesChange?: OnSnapLinesChange;
	isDefaultMode?: boolean;
	isTextEditingEnabled?: boolean;
}) {
	const editor = useEditor();
	const isShiftHeldRef = useShiftKey();
	const viewport = usePreviewViewport();
	const deps: PreviewInteractionDeps = {
		viewport: {
			screenToCanvas: viewport.screenToCanvas,
			screenPixelsToLogicalThreshold: viewport.screenPixelsToLogicalThreshold,
		},
		input: {
			isShiftHeld: () => isShiftHeldRef.current,
		},
		scene: {
			getTracks: () => editor.scenes.getActiveScene().tracks,
			getCurrentTime: () => editor.playback.getCurrentTime(),
			getMediaAssets: () => editor.media.getAssets(),
			getCanvasSize: () => editor.project.getActive().settings.canvasSize,
		},
		selection: {
			getSelected: () => editor.selection.getSelectedElements(),
			setSelected: (elements) =>
				editor.selection.setSelectedElements({ elements: [...elements] }),
			clearSelection: () => editor.selection.clearSelection(),
		},
		timeline: {
			getElementsWithTracks: ({ elements }) =>
				editor.timeline.getElementsWithTracks({ elements: [...elements] }),
			previewElements: (updates) =>
				editor.timeline.previewElements({ updates: [...updates] }),
			commitPreview: () =>
				void editor.timeline
					.commitPreview()
					.catch((error) => console.error("Timeline mutation failed:", error)),
			discardPreview: () => editor.timeline.discardPreview(),
		},
		playback: {
			getIsPlaying: () => editor.playback.getIsPlaying(),
			subscribe: (listener) => editor.playback.subscribe(listener),
		},
		preview: {
			isDefaultMode: () => isDefaultMode,
			isTextEditingEnabled: () => isTextEditingEnabled,
			onSnapLinesChange,
		},
	};

	const depsRef = useRef<PreviewInteractionDeps>(deps);
	depsRef.current = deps;

	const controllerRef = useRef<PreviewInteractionController | null>(null);
	if (!controllerRef.current) {
		controllerRef.current = new PreviewInteractionController({
			depsRef: depsRef as PreviewInteractionDepsRef,
		});
	}
	const controller = controllerRef.current;

	const [, rerender] = useReducer((n: number) => n + 1, 0);
	useEffect(() => controller.subscribe({ listener: rerender }), [controller]);

	useEffect(() => {
		if (!controller.isDragging) return;
		return registerCanceller({ fn: () => controller.cancel() });
	}, [controller.isDragging, controller]);

	useEffect(() => () => controller.destroy(), [controller]);

	return {
		onPointerDown: controller.onPointerDown,
		onPointerMove: controller.onPointerMove,
		onPointerUp: controller.onPointerUp,
		onPointerCancel: controller.onPointerCancel,
		onLostPointerCapture: controller.onLostPointerCapture,
		onDoubleClick: controller.onDoubleClick,
		editingText: controller.editingText,
		commitTextEdit: controller.commitTextEdit,
	};
}
