import { useCallback, useEffect, useRef, useState } from "react";
import { usePreviewViewport } from "@/components/editor/panels/preview/preview-viewport";
import { useEditor } from "@/hooks/use-editor";
import { useShiftKey } from "@/hooks/use-shift-key";
import { getElementLocalTime } from "@/lib/animation";
import { resolveMasksAtTime } from "@/lib/animation/mask-param-channel";
import { masksRegistry } from "@/lib/masks";
import {
	getMaskableElementKey,
	resolveActiveMaskId,
	useActiveMaskStore,
} from "@/stores/active-mask-store";
import { onPixelMaskAssetReady } from "@/lib/pixelmask/assets";
import {
	parseFreeformMaskHandleId,
	parseFreeformMaskSegmentHandleId,
} from "@/lib/masks/freeform/path";
import {
	getVisibleElementsWithBounds,
	type ElementBounds,
} from "@/lib/preview/element-bounds";
import {
	SNAP_THRESHOLD_SCREEN_PIXELS,
	type SnapLine,
} from "@/lib/preview/preview-snap";
import type { SelectedMaskPointSelection } from "@/lib/selection/editor-selection";
import type { Mask, MaskInteractionResult } from "@/lib/masks/types";
import { findTrackInSceneTracks, type MaskableElement } from "@/lib/timeline";
import { roundMediaTime, type MediaTime } from "@/lib/wasm";
import { registerCanceller } from "@/lib/cancel-interaction";

interface DragState {
	trackId: string;
	elementId: string;
	handleId: string;
	startCanvasX: number;
	startCanvasY: number;
	startParams: Mask["params"];
	maskId: string;
	maskType: Mask["type"];
	localTime: MediaTime;
	bounds: ElementBounds;
	changedParamKeys?: string[];
}

interface PendingSegmentInsertState {
	trackId: string;
	elementId: string;
	maskId: string;
	segmentIndex: number;
	segmentStartPointId?: string;
	segmentEndPointId?: string;
	startClientX: number;
	startClientY: number;
	startCanvasX: number;
	startCanvasY: number;
	startParams: Mask["params"];
	localTime: MediaTime;
	bounds: ElementBounds;
}

const SEGMENT_CLICK_DRAG_THRESHOLD_PX = 4;

function isMaskSelectionForElement({
	trackId,
	elementId,
	maskId,
	selection,
}: {
	trackId: string;
	elementId: string;
	maskId: string;
	selection: SelectedMaskPointSelection | null;
}): boolean {
	if (!selection) {
		return false;
	}
	return (
		selection.trackId === trackId &&
		selection.elementId === elementId &&
		selection.maskId === maskId
	);
}

function getChangedMaskParams({
	startParams,
	params,
}: {
	startParams: Mask["params"];
	params: Partial<Mask["params"]>;
}): Partial<Mask["params"]> {
	return Object.fromEntries(
		Object.entries(params).filter(
			([key, value]) => !Object.is(value, Reflect.get(startParams, key)),
		),
	);
}

export function useMaskHandles({
	onSnapLinesChange,
}: {
	onSnapLinesChange?: (lines: SnapLine[]) => void;
}) {
	const editor = useEditor();
	const isShiftHeldRef = useShiftKey();
	const viewport = usePreviewViewport();
	const [activeHandleId, setActiveHandleId] = useState<string | null>(null);
	const [, refreshMatte] = useState(0);
	useEffect(
		() => onPixelMaskAssetReady(() => refreshMatte((value) => value + 1)),
		[],
	);
	const dragStateRef = useRef<DragState | null>(null);
	const pendingSegmentInsertRef = useRef<PendingSegmentInsertState | null>(
		null,
	);
	const captureRef = useRef<{ element: HTMLElement; pointerId: number } | null>(
		null,
	);

	const tracks = useEditor(
		(e) => e.timeline.getPreviewTracks() ?? e.scenes.getActiveScene().tracks,
	);
	const currentTime = useEditor((e) => e.playback.getCurrentTime());
	const rawTracks = useEditor((e) => e.scenes.getActiveScene().tracks);
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const canvasSize = useEditor(
		(e) => e.project.getActive().settings.canvasSize,
	);
	const selectedElements = useEditor((e) => e.selection.getSelectedElements());
	const projectId = useEditor((e) => e.project.getActive().metadata.id);
	const selectedElementMaskKey =
		selectedElements.length === 1
			? getMaskableElementKey({ projectId, ...selectedElements[0] })
			: null;
	const storedActiveMaskId = useActiveMaskStore((state) =>
		selectedElementMaskKey
			? state.activeMaskByElement[selectedElementMaskKey]
			: undefined,
	);
	const setActiveMask = useActiveMaskStore((state) => state.setActiveMask);
	const selectedMaskPointSelection = useEditor((e) =>
		e.selection.getSelectedMaskPointSelection(),
	);

	const elementsWithBounds = getVisibleElementsWithBounds({
		tracks,
		currentTime,
		canvasSize,
		mediaAssets,
	});

	const selectedWithMask =
		selectedElements.length === 1
			? (() => {
					const sel = selectedElements[0];
					const entry = elementsWithBounds.find(
						(item) =>
							item.trackId === sel.trackId && item.elementId === sel.elementId,
					);
					if (!entry) return null;
					const renderElement = entry.element as MaskableElement;
					const element = (findTrackInSceneTracks({
						tracks: rawTracks,
						trackId: entry.trackId,
					})?.elements.find((candidate) => candidate.id === entry.elementId) ??
						renderElement) as MaskableElement;
					const localTime = roundMediaTime({
						time: getElementLocalTime({
							timelineTime: currentTime,
							elementStartTime: element.startTime,
							elementDuration: element.duration,
						}),
					});
					const masks =
						resolveMasksAtTime({
							masks: renderElement.masks,
							animations: renderElement.animations,
							localTime,
						}) ?? [];
					if (masks.length === 0) return null;
					const selectedPointMaskId = masks.some((mask) =>
						isMaskSelectionForElement({
							trackId: entry.trackId,
							elementId: entry.elementId,
							maskId: mask.id,
							selection: selectedMaskPointSelection,
						}),
					)
						? selectedMaskPointSelection?.maskId
						: null;
					const activeMaskId = resolveActiveMaskId({
						maskIds: masks.map((mask) => mask.id),
						storedMaskId: storedActiveMaskId,
						selectedPointMaskId,
					});
					const mask =
						masks.find((candidate) => candidate.id === activeMaskId) ??
						masks[0];
					return { ...entry, element, mask, localTime };
				})()
			: null;

	const { handles: baseHandlePositions, overlays }: MaskInteractionResult =
		selectedWithMask
			? (() => {
					const def = masksRegistry.get(selectedWithMask.mask.type);
					const { x: scaleX, y: scaleY } = viewport.getDisplayScale();
					const displayScale = (scaleX + scaleY) / 2;
					return def.interaction.getInteraction({
						params: selectedWithMask.mask.params,
						bounds: selectedWithMask.bounds,
						displayScale,
						scaleX,
						scaleY,
					});
				})()
			: { handles: [], overlays: [] };

	const selectedPointIds = new Set(
		selectedWithMask &&
			isMaskSelectionForElement({
				trackId: selectedWithMask.trackId,
				elementId: selectedWithMask.elementId,
				maskId: selectedWithMask.mask.id,
				selection: selectedMaskPointSelection,
			})
			? (selectedMaskPointSelection?.pointIds ?? [])
			: [],
	);

	const handlePositions = baseHandlePositions.map((handle) => {
		const parsedHandle = parseFreeformMaskHandleId({ handleId: handle.id });
		if (!parsedHandle || parsedHandle.part !== "anchor") {
			return handle;
		}
		return {
			...handle,
			isSelected: selectedPointIds.has(parsedHandle.pointId),
		};
	});

	const freeformMaskPointIds =
		selectedWithMask?.mask.type === "freeform"
			? handlePositions
					.filter((h) => h.kind === "point")
					.map((h) => {
						const parsedHandle = parseFreeformMaskHandleId({ handleId: h.id });
						return parsedHandle?.part === "anchor"
							? parsedHandle.pointId
							: null;
					})
					.filter((id): id is string => id !== null)
			: [];
	const isCreatingFreeformMask =
		selectedWithMask?.mask.type === "freeform" &&
		(!selectedWithMask.mask.params.closed || freeformMaskPointIds.length === 0);

	useEffect(() => {
		if (!selectedMaskPointSelection) {
			return;
		}
		if (
			!selectedWithMask ||
			selectedWithMask.mask.type !== "freeform" ||
			!isMaskSelectionForElement({
				trackId: selectedWithMask.trackId,
				elementId: selectedWithMask.elementId,
				maskId: selectedWithMask.mask.id,
				selection: selectedMaskPointSelection,
			})
		) {
			editor.selection.clearMaskPointSelection();
			return;
		}

		const availablePointIds = new Set(freeformMaskPointIds);
		const nextSelectedPointIds = selectedMaskPointSelection.pointIds.filter(
			(pointId) => availablePointIds.has(pointId),
		);
		if (
			nextSelectedPointIds.length === selectedMaskPointSelection.pointIds.length
		) {
			return;
		}
		if (nextSelectedPointIds.length === 0) {
			editor.selection.clearMaskPointSelection();
			return;
		}

		editor.selection.setSelectedMaskPoints({
			selection: {
				...selectedMaskPointSelection,
				pointIds: nextSelectedPointIds,
			},
		});
	}, [
		freeformMaskPointIds,
		editor.selection,
		selectedMaskPointSelection,
		selectedWithMask,
	]);

	const updateFreeformMaskPointSelection = useCallback(
		({
			pointId,
			toggleSelection,
		}: {
			pointId: string;
			toggleSelection: boolean;
		}) => {
			if (!selectedWithMask || selectedWithMask.mask.type !== "freeform") {
				return;
			}

			const isSelectionForCurrentMask = isMaskSelectionForElement({
				trackId: selectedWithMask.trackId,
				elementId: selectedWithMask.elementId,
				maskId: selectedWithMask.mask.id,
				selection: selectedMaskPointSelection,
			});
			const currentPointIds = isSelectionForCurrentMask
				? (selectedMaskPointSelection?.pointIds ?? [])
				: [];
			const nextPointIds = toggleSelection
				? currentPointIds.includes(pointId)
					? currentPointIds.filter(
							(currentPointId) => currentPointId !== pointId,
						)
					: [...currentPointIds, pointId]
				: [pointId];

			if (nextPointIds.length === 0) {
				editor.selection.clearMaskPointSelection();
				return;
			}
			setActiveMask({
				projectId,
				trackId: selectedWithMask.trackId,
				elementId: selectedWithMask.elementId,
				maskId: selectedWithMask.mask.id,
			});

			editor.selection.setSelectedMaskPoints({
				selection: {
					trackId: selectedWithMask.trackId,
					elementId: selectedWithMask.elementId,
					maskId: selectedWithMask.mask.id,
					pointIds: nextPointIds,
				},
			});
		},
		[
			editor.selection,
			projectId,
			selectedMaskPointSelection,
			selectedWithMask,
			setActiveMask,
		],
	);

	const discardOwnedMaskPreview = useCallback(() => {
		const gesture = dragStateRef.current ?? pendingSegmentInsertRef.current;
		if (gesture)
			editor.timeline.discardMaskPreview({
				trackId: gesture.trackId,
				elementId: gesture.elementId,
				maskId: gesture.maskId,
			});
	}, [editor.timeline]);

	const clearMaskHandleState = useCallback(() => {
		dragStateRef.current = null;
		pendingSegmentInsertRef.current = null;
		setActiveHandleId(null);
		onSnapLinesChange?.([]);
	}, [onSnapLinesChange]);

	const releaseCapturedPointer = useCallback(() => {
		const capture = captureRef.current;
		if (!capture) return;

		if (capture.element.hasPointerCapture(capture.pointerId)) {
			capture.element.releasePointerCapture(capture.pointerId);
		}

		captureRef.current = null;
	}, []);

	useEffect(() => {
		if (!activeHandleId) return;

		return registerCanceller({
			fn: () => {
				discardOwnedMaskPreview();
				clearMaskHandleState();
				releaseCapturedPointer();
			},
		});
	}, [
		activeHandleId,
		clearMaskHandleState,
		discardOwnedMaskPreview,
		releaseCapturedPointer,
	]);

	const handlePointerDown = useCallback(
		({ event, handleId }: { event: React.PointerEvent; handleId: string }) => {
			if (!selectedWithMask) return;
			if (event.isPrimary === false) {
				if (captureRef.current) {
					discardOwnedMaskPreview();
					clearMaskHandleState();
					releaseCapturedPointer();
				}
				return;
			}
			if (captureRef.current) {
				if (captureRef.current.pointerId === event.pointerId) return;
				discardOwnedMaskPreview();
				clearMaskHandleState();
				releaseCapturedPointer();
				return;
			}
			if (event.button !== 0) return;
			event.stopPropagation();
			const parsedHandle =
				selectedWithMask.mask.type === "freeform"
					? parseFreeformMaskHandleId({ handleId })
					: null;
			const parsedSegmentHandle =
				selectedWithMask.mask.type === "freeform"
					? parseFreeformMaskSegmentHandleId({ handleId })
					: null;
			if (isCreatingFreeformMask) {
				const firstPointId = freeformMaskPointIds[0];
				if (
					firstPointId &&
					handleId === `point:${firstPointId}:anchor` &&
					freeformMaskPointIds.length >= 3 &&
					selectedWithMask.mask.type === "freeform"
				) {
					void editor.timeline
						.updateMaskParams({
							trackId: selectedWithMask.trackId,
							elementId: selectedWithMask.elementId,
							maskId: selectedWithMask.mask.id,
							params: { closed: true },
							localTime: selectedWithMask.localTime,
						})
						.catch((error) =>
							console.error("Timeline mutation failed:", error),
						);
				}
				return;
			}

			const pos = viewport.screenToCanvas({
				clientX: event.clientX,
				clientY: event.clientY,
			});
			if (!pos) return;

			if (parsedSegmentHandle && selectedWithMask.mask.type === "freeform") {
				setActiveHandleId(handleId);
				pendingSegmentInsertRef.current = {
					trackId: selectedWithMask.trackId,
					elementId: selectedWithMask.elementId,
					maskId: selectedWithMask.mask.id,
					segmentIndex: parsedSegmentHandle.segmentIndex,
					segmentStartPointId:
						selectedWithMask.mask.params.path[parsedSegmentHandle.segmentIndex]
							?.id,
					segmentEndPointId: (
						selectedWithMask.mask.params.path[
							parsedSegmentHandle.segmentIndex + 1
						] ??
						(selectedWithMask.mask.params.closed
							? selectedWithMask.mask.params.path[0]
							: undefined)
					)?.id,
					startClientX: event.clientX,
					startClientY: event.clientY,
					startCanvasX: pos.x,
					startCanvasY: pos.y,
					startParams: { ...selectedWithMask.mask.params },
					localTime: selectedWithMask.localTime,
					bounds: selectedWithMask.bounds,
				};
				const captureTarget = event.currentTarget as HTMLElement;
				captureTarget.setPointerCapture(event.pointerId);
				captureRef.current = {
					element: captureTarget,
					pointerId: event.pointerId,
				};
				return;
			}

			if (parsedHandle?.part === "anchor") {
				updateFreeformMaskPointSelection({
					pointId: parsedHandle.pointId,
					toggleSelection: event.shiftKey,
				});
				if (event.shiftKey) {
					return;
				}
			} else if (selectedWithMask.mask.type === "freeform") {
				editor.selection.clearMaskPointSelection();
			}

			dragStateRef.current = {
				trackId: selectedWithMask.trackId,
				elementId: selectedWithMask.elementId,
				handleId,
				startCanvasX: pos.x,
				startCanvasY: pos.y,
				startParams: { ...selectedWithMask.mask.params },
				maskId: selectedWithMask.mask.id,
				maskType: selectedWithMask.mask.type,
				localTime: selectedWithMask.localTime,
				bounds: selectedWithMask.bounds,
			};
			setActiveHandleId(handleId);
			const captureTarget = event.currentTarget as HTMLElement;
			captureTarget.setPointerCapture(event.pointerId);
			captureRef.current = {
				element: captureTarget,
				pointerId: event.pointerId,
			};
		},
		[
			clearMaskHandleState,
			discardOwnedMaskPreview,
			freeformMaskPointIds,
			editor.selection,
			editor.timeline,
			isCreatingFreeformMask,
			selectedWithMask,
			updateFreeformMaskPointSelection,
			releaseCapturedPointer,
			viewport,
		],
	);

	const handleCanvasPointerDown = useCallback(
		({ event }: { event: React.PointerEvent }) => {
			if (!selectedWithMask || !isCreatingFreeformMask) return;
			if (event.button !== 0 || event.isPrimary === false) return;
			if (selectedWithMask.mask.type !== "freeform") return;

			event.stopPropagation();
			const pos = viewport.screenToCanvas({
				clientX: event.clientX,
				clientY: event.clientY,
			});
			if (!pos) return;

			void editor.timeline
				.appendFreeformMaskPoint({
					trackId: selectedWithMask.trackId,
					elementId: selectedWithMask.elementId,
					maskId: selectedWithMask.mask.id,
					canvasPoint: pos,
					bounds: selectedWithMask.bounds,
					localTime: selectedWithMask.localTime,
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor.timeline, isCreatingFreeformMask, selectedWithMask, viewport],
	);

	const handlePointerMove = useCallback(
		({ event }: { event: React.PointerEvent }) => {
			const capture = captureRef.current;
			if (!capture || capture.pointerId !== event.pointerId) return;

			const pendingSegmentInsert = pendingSegmentInsertRef.current;
			if (pendingSegmentInsert && !dragStateRef.current) {
				const distance = Math.hypot(
					event.clientX - pendingSegmentInsert.startClientX,
					event.clientY - pendingSegmentInsert.startClientY,
				);
				if (distance >= SEGMENT_CLICK_DRAG_THRESHOLD_PX) {
					dragStateRef.current = {
						trackId: pendingSegmentInsert.trackId,
						elementId: pendingSegmentInsert.elementId,
						handleId: "position",
						startCanvasX: pendingSegmentInsert.startCanvasX,
						startCanvasY: pendingSegmentInsert.startCanvasY,
						startParams: pendingSegmentInsert.startParams,
						maskId: pendingSegmentInsert.maskId,
						maskType: "freeform",
						localTime: pendingSegmentInsert.localTime,
						bounds: pendingSegmentInsert.bounds,
					};
					pendingSegmentInsertRef.current = null;
					setActiveHandleId("position");
				}
			}

			const drag = dragStateRef.current;
			if (!drag) return;

			const pos = viewport.screenToCanvas({
				clientX: event.clientX,
				clientY: event.clientY,
			});
			if (!pos) return;

			const deltaX = pos.x - drag.startCanvasX;
			const deltaY = pos.y - drag.startCanvasY;
			const def = masksRegistry.get(drag.maskType);

			const rawParams = def.computeParamUpdate({
				handleId: drag.handleId,
				startParams: drag.startParams,
				deltaX,
				deltaY,
				startCanvasX: drag.startCanvasX,
				startCanvasY: drag.startCanvasY,
				bounds: drag.bounds,
				canvasSize,
			});
			const proposedParams = { ...drag.startParams, ...rawParams };

			const snapThreshold = viewport.screenPixelsToLogicalThreshold({
				screenPixels: SNAP_THRESHOLD_SCREEN_PIXELS,
			});
			const { params: nextParams, activeLines } = isShiftHeldRef.current
				? { params: proposedParams, activeLines: [] as SnapLine[] }
				: (def.interaction.snap?.({
						handleId: drag.handleId,
						startParams: drag.startParams,
						proposedParams,
						bounds: drag.bounds,
						canvasSize,
						snapThreshold,
					}) ?? { params: proposedParams, activeLines: [] as SnapLine[] });

			onSnapLinesChange?.(activeLines);

			const changedParams = getChangedMaskParams({
				startParams: drag.startParams,
				params: nextParams,
			});
			if (Object.keys(changedParams).length === 0) {
				editor.timeline.discardMaskPreview({
					trackId: drag.trackId,
					elementId: drag.elementId,
					maskId: drag.maskId,
				});
				drag.changedParamKeys = [];
				return;
			}
			const keys = new Set([
				...(drag.changedParamKeys ?? []),
				...Object.keys(changedParams),
			]);
			drag.changedParamKeys = [...keys];
			editor.timeline.previewMaskParams({
				trackId: drag.trackId,
				elementId: drag.elementId,
				maskId: drag.maskId,
				params: Object.fromEntries(
					[...keys].map((key) => [key, Reflect.get(nextParams, key)]),
				),
				localTime: drag.localTime,
			});
		},
		[canvasSize, editor, isShiftHeldRef, onSnapLinesChange, viewport],
	);

	const handlePointerUp = useCallback(
		({ event }: { event: React.PointerEvent }) => {
			const capture = captureRef.current;
			if (!capture || capture.pointerId !== event.pointerId) return;

			const pendingSegmentInsert = pendingSegmentInsertRef.current;
			if (pendingSegmentInsert && !dragStateRef.current) {
				void editor.timeline
					.insertFreeformMaskPoint({
						trackId: pendingSegmentInsert.trackId,
						elementId: pendingSegmentInsert.elementId,
						maskId: pendingSegmentInsert.maskId,
						segmentIndex: pendingSegmentInsert.segmentIndex,
						segmentStartPointId: pendingSegmentInsert.segmentStartPointId,
						segmentEndPointId: pendingSegmentInsert.segmentEndPointId,
						canvasPoint: {
							x: pendingSegmentInsert.startCanvasX,
							y: pendingSegmentInsert.startCanvasY,
						},
						bounds: pendingSegmentInsert.bounds,
						localTime: pendingSegmentInsert.localTime,
					})
					.catch((error) => console.error("Timeline mutation failed:", error));
				clearMaskHandleState();
				releaseCapturedPointer();
				return;
			}

			if (dragStateRef.current) {
				void editor.timeline
					.commitPreview()
					.catch((error) => console.error("Timeline mutation failed:", error));
				clearMaskHandleState();
			}
			releaseCapturedPointer();
		},
		[clearMaskHandleState, editor, releaseCapturedPointer],
	);

	const handlePointerCancel = useCallback(
		({ event }: { event: React.PointerEvent }) => {
			const capture = captureRef.current;
			if (!capture || capture.pointerId !== event.pointerId) return;
			discardOwnedMaskPreview();
			clearMaskHandleState();
			releaseCapturedPointer();
		},
		[clearMaskHandleState, discardOwnedMaskPreview, releaseCapturedPointer],
	);

	const handleLostPointerCapture = handlePointerCancel;

	return {
		selectedWithMask,
		handlePositions,
		overlays,
		isCreatingFreeformMask,
		handleCanvasPointerDown,
		activeHandleId,
		handlePointerDown,
		handlePointerMove,
		handlePointerUp,
		handlePointerCancel,
		handleLostPointerCapture,
	};
}
