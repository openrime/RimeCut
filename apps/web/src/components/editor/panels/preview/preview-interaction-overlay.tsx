import { useState } from "react";
import { usePreviewViewport } from "@/components/editor/panels/preview/preview-viewport";
import { usePreviewInteraction } from "@/hooks/use-preview-interaction";
import type { SnapLine } from "@/lib/preview/preview-snap";
import { TransformHandles } from "./transform-handles";
import { MaskHandles } from "./mask-handles";
import { TrackingHandles } from "./tracking-handles";
import { PanoramaHandles } from "./panorama-handles";
import { SnapGuides } from "./snap-guides";
import { TextEditOverlay } from "./text-edit-overlay";
import { usePropertiesStore } from "../properties/stores/properties-store";
import { useEditor } from "@/hooks/use-editor";
import { cancelInteraction } from "@/lib/cancel-interaction";

function deriveCanvasMode(
	activeElement: {
		id: string;
		type: string;
		params?: Record<string, unknown>;
	} | null,
	activeTabPerType: Record<string, string>,
): string {
	if (!activeElement) return "transform";
	const isPanorama =
		activeElement.type === "video" &&
		typeof activeElement.params?.["panorama.mode"] === "string";
	const tab =
		activeTabPerType[isPanorama ? activeElement.id : activeElement.type];
	if (!tab) return isPanorama ? "panorama" : "transform";
	return tab;
}

export function PreviewInteractionOverlay() {
	const [snapLines, setSnapLines] = useState<SnapLine[]>([]);
	const editor = useEditor();
	const viewport = usePreviewViewport();
	const selectedElements = useEditor((e) => e.selection.getSelectedElements());
	const activeTabPerType = usePropertiesStore((s) => s.activeTabPerType);

	const selectedRef =
		selectedElements.length === 1 ? selectedElements[0] : null;
	const activeTrack = selectedRef
		? editor.timeline.getTrackById({ trackId: selectedRef.trackId })
		: null;
	const activeElement =
		activeTrack?.elements.find(
			(element) => element.id === selectedRef?.elementId,
		) ?? null;
	const canvasMode = deriveCanvasMode(activeElement, activeTabPerType);

	const {
		onPointerDown,
		onPointerMove,
		onPointerUp,
		onPointerCancel,
		onLostPointerCapture,
		onDoubleClick,
		editingText,
		commitTextEdit,
	} = usePreviewInteraction({
		onSnapLinesChange: setSnapLines,
		isDefaultMode: canvasMode === "transform",
		isTextEditingEnabled: canvasMode === "transform" || canvasMode === "text",
	});

	const handlePointerDown = (event: React.PointerEvent) => {
		if (event.pointerType === "touch" && !event.isPrimary) {
			cancelInteraction();
			onPointerDown(event);
			return;
		}
		if (viewport.handlePanPointerDown({ event })) {
			return;
		}

		onPointerDown(event);
	};

	const handlePointerMove = (event: React.PointerEvent) => {
		if (viewport.handlePanPointerMove({ event })) {
			return;
		}

		onPointerMove(event);
	};

	const handlePointerUp = (event: React.PointerEvent) => {
		if (viewport.handlePanPointerUp({ event })) {
			return;
		}

		onPointerUp(event);
	};

	const handlePointerCancel = (event: React.PointerEvent) => {
		if (viewport.handlePanPointerUp({ event })) {
			return;
		}

		onPointerCancel(event);
	};

	const handleLostPointerCapture = (event: React.PointerEvent) => {
		if (viewport.handlePanPointerUp({ event })) {
			return;
		}

		onLostPointerCapture(event);
	};

	const renderOverlay = () => {
		if (editingText) {
			return (
				<TextEditOverlay
					trackId={editingText.trackId}
					elementId={editingText.elementId}
					element={editingText.element}
					onCommit={commitTextEdit}
				/>
			);
		}
		switch (canvasMode) {
			case "masks":
				return <MaskHandles onSnapLinesChange={setSnapLines} />;
			case "tracking":
				return <TrackingHandles />;
			case "panorama":
				return <PanoramaHandles />;
			case "transform":
				return <TransformHandles onSnapLinesChange={setSnapLines} />;
			default:
				return null;
		}
	};

	return (
		<div className="absolute inset-0 touch-none">
			<div
				className="absolute inset-0 pointer-events-auto"
				role="application"
				aria-label="Preview canvas"
				style={{
					cursor: viewport.isPanning
						? "grabbing"
						: viewport.canPan
							? "default"
							: undefined,
				}}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={handlePointerCancel}
				onLostPointerCapture={handleLostPointerCapture}
				onDoubleClick={onDoubleClick}
				onDragStart={(e) => e.preventDefault()}
			/>
			{renderOverlay()}
			<SnapGuides lines={snapLines} />
		</div>
	);
}
