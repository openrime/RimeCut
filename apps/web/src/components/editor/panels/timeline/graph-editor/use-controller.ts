"use client";

import { getRetimeSourceTime } from "@/lib/animation/retime-channel";
import { getClipTimeAtSourceTime } from "@/lib/retime";
import { roundMediaTime, type MediaTime } from "@/lib/wasm";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { registerCanceller } from "@/lib/cancel-interaction";
import type { NormalizedCubicBezier } from "@/lib/animation/types";
import { useKeyframeSelection } from "@/hooks/timeline/element/use-keyframe-selection";
import { useMovementStore } from "@/stores/movement-store";
import { updateMovementRanges } from "@/lib/movement";
import type { VideoElement } from "@/lib/timeline/types";
import { toast } from "sonner";
import {
	applyGraphEditorElementCurvePreview,
	buildGraphEditorCurvePatches,
	resolveGraphEditorSelectionState,
	type GraphEditorComponentOption,
	type GraphEditorSelectionState,
} from "./session";

export function useGraphEditorController() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const renderTracks = useEditor(
		(currentEditor) =>
			currentEditor.timeline.getPreviewTracks() ??
			currentEditor.scenes.getActiveScene().tracks,
	);
	const { selectedKeyframes } = useKeyframeSelection();
	const [open, setOpen] = useState(false);
	const [activeComponentKey, setActiveComponentKey] = useState<string | null>(
		null,
	);
	const hasPreviewRef = useRef(false);
	const speedPreviewAnchorRef = useRef<{
		sourceTime: MediaTime;
		playhead: MediaTime;
		trimStart: MediaTime;
	} | null>(null);
	const { selectedMovementId, selectedElementRef } = useMovementStore();

	const movementSelection = useMemo(() => {
		if (
			selectedKeyframes.length > 0 ||
			!selectedMovementId ||
			!selectedElementRef
		) {
			return null;
		}
		const allTracks = [
			...renderTracks.overlay,
			renderTracks.main,
			...renderTracks.audio,
		];
		const track = allTracks.find((t) => t.id === selectedElementRef.trackId);
		const element = track?.elements.find(
			(el) => el.id === selectedElementRef.elementId,
		);
		if (!element || element.type !== "video") return null;
		const videoEl = element as VideoElement;
		const movement = videoEl.movements?.find(
			(m) => m.id === selectedMovementId,
		);
		if (!movement) return null;
		return {
			trackId: selectedElementRef.trackId,
			elementId: selectedElementRef.elementId,
			element,
			movement,
		};
	}, [
		renderTracks,
		selectedElementRef,
		selectedKeyframes.length,
		selectedMovementId,
	]);

	const state = useMemo<GraphEditorSelectionState>(() => {
		if (movementSelection) {
			const { movement, trackId, elementId, element } = movementSelection;
			const componentOptions: GraphEditorComponentOption[] = [];
			for (const [channelKey, keys] of Object.entries(movement.channels)) {
				if (keys.length < 2 || keys.every((key) => key.value === keys[0].value))
					continue;
				const dotIndex = channelKey.lastIndexOf(".");
				const channelBase =
					dotIndex >= 0
						? channelKey.slice(dotIndex + 1).toUpperCase()
						: channelKey.toUpperCase();
				const segmentCount = Math.max(1, keys.length - 1);
				for (let i = 0; i < segmentCount; i++) {
					const segKey = `${channelKey}:${i}`;
					const segLabel =
						segmentCount === 1
							? channelBase
							: `${channelBase} (${(keys[i].time * 100).toFixed(0)}%–${((keys[i + 1]?.time ?? 1) * 100).toFixed(0)}%)`;
					componentOptions.push({ key: segKey, label: segLabel });
				}
			}
			const activeOpt =
				componentOptions.find((opt) => opt.key === activeComponentKey) ??
				componentOptions[0];
			const activeKey = activeOpt?.key ?? null;
			let cubicBezier: NormalizedCubicBezier = [0, 0, 1, 1];
			if (activeKey) {
				const [ch, segStr] = activeKey.split(":");
				const segIndex = parseInt(segStr, 10) || 0;
				const rawEasing = movement.channels[ch]?.[segIndex]?.easing;
				if (rawEasing && Array.isArray(rawEasing) && rawEasing.length === 4) {
					cubicBezier = rawEasing as NormalizedCubicBezier;
				}
			}

			return {
				status: "ready",
				trackId,
				elementId,
				element,
				segments: [],
				cubicBezier,
				componentOptions,
				activeComponentKey: activeKey,
				message: t("assets.movement.curve_title"),
			};
		}

		return resolveGraphEditorSelectionState({
			tracks: renderTracks,
			selectedKeyframes,
			preferredComponentKey: activeComponentKey,
			t,
		});
	}, [
		activeComponentKey,
		movementSelection,
		renderTracks,
		selectedKeyframes,
		t,
	]);

	const stateKey =
		state.status === "ready"
			? `${state.trackId}:${state.elementId}:${state.activeComponentKey}:${state.segments
					.map(
						(segment) =>
							`${segment.propertyPath}:${segment.keyframeId}:${segment.context.componentKey}`,
					)
					.join("|")}`
			: `${state.status}:${state.reason}:${state.activeComponentKey ?? "none"}`;
	const previousStateKeyRef = useRef(stateKey);

	const discardPreview = useCallback(() => {
		if (!hasPreviewRef.current) {
			return;
		}

		editor.timeline.discardPreview();
		if (speedPreviewAnchorRef.current)
			editor.playback.seek({ time: speedPreviewAnchorRef.current.playhead });
		speedPreviewAnchorRef.current = null;
		hasPreviewRef.current = false;
	}, [editor]);
	useEffect(() => () => discardPreview(), [discardPreview]);

	useEffect(() => {
		if (hasPreviewRef.current && previousStateKeyRef.current !== stateKey) {
			discardPreview();
		}

		previousStateKeyRef.current = stateKey;
	}, [discardPreview, stateKey]);

	useEffect(() => {
		if (!open) {
			return;
		}

		return registerCanceller({
			fn: () => {
				discardPreview();
				setOpen(false);
			},
		});
	}, [discardPreview, open]);

	const handleOpenChange = useCallback(
		(nextOpen: boolean) => {
			if (!nextOpen) {
				discardPreview();
			}

			setOpen(nextOpen);
		},
		[discardPreview],
	);

	const handleActiveComponentKeyChange = useCallback(
		(nextComponentKey: string) => {
			discardPreview();
			setActiveComponentKey(nextComponentKey);
		},
		[discardPreview],
	);

	const handlePreviewValue = useCallback(
		(nextValue: NormalizedCubicBezier) => {
			if (state.status !== "ready") {
				return;
			}

			const nextElement = state.segments.reduce(
				(element, segment) =>
					segment.allContexts.reduce(
						(next, context) =>
							applyGraphEditorElementCurvePreview({
								element: next,
								context,
								cubicBezier: nextValue,
								referenceSpanValue: segment.referenceSpanValue,
							}),
						element,
					),
				state.element,
			);
			const isSpeed = state.segments.some(
				(segment) => segment.propertyPath === "retime.speed",
			);
			if (isSpeed && !speedPreviewAnchorRef.current) {
				const playhead = editor.playback.getCurrentTime();
				speedPreviewAnchorRef.current = {
					playhead,
					trimStart: state.element.trimStart,
					sourceTime: getRetimeSourceTime({
						element: state.element,
						time: Math.max(
							0,
							Math.min(
								state.element.duration,
								playhead - state.element.startTime,
							),
						),
					}),
				};
			}
			try {
				editor.timeline.previewElements({
					updates: [
						{
							trackId: state.trackId,
							elementId: state.elementId,
							updates: {
								animations: nextElement.animations,
								...(isSpeed && "retime" in nextElement
									? { retime: nextElement.retime }
									: {}),
							},
						},
					],
				});
				const anchor = speedPreviewAnchorRef.current;
				if (anchor && "retime" in nextElement)
					editor.playback.seek({
						time: roundMediaTime({
							time:
								state.element.startTime +
								getClipTimeAtSourceTime({
									sourceTime: anchor.sourceTime - anchor.trimStart,
									sourceStart: anchor.trimStart,
									retime: nextElement.retime,
								}),
						}),
					});
			} catch (error) {
				editor.timeline.discardPreview();
				if (speedPreviewAnchorRef.current)
					editor.playback.seek({
						time: speedPreviewAnchorRef.current.playhead,
					});
				speedPreviewAnchorRef.current = null;
				hasPreviewRef.current = false;
				throw error;
			}
			hasPreviewRef.current = true;
		},
		[editor, state],
	);

	const handleCommitValue = useCallback(
		(nextValue: NormalizedCubicBezier) => {
			if (state.status !== "ready") {
				return;
			}
			if (movementSelection) {
				const { movement, trackId, elementId } = movementSelection;
				const activeKey = state.activeComponentKey;
				if (!activeKey) return;
				const [propertyPath, segment] = activeKey.split(":");
				void updateMovementRanges({
					updates: [
						{
							trackId,
							elementId,
							movementId: movement.id,
							channelCurve: {
								propertyPath,
								segmentIndex: Number(segment),
								easing: [
									nextValue[0],
									nextValue[1],
									nextValue[2],
									nextValue[3],
								],
							},
						},
					],
				}).catch((error) =>
					toast.error(
						error instanceof Error
							? error.message
							: t("assets.movement.error_easing"),
					),
				);
				hasPreviewRef.current = false;
				return;
			}

			const commitAnchor = speedPreviewAnchorRef.current;
			void editor.timeline
				.updateKeyframeCurves({
					keyframes: state.segments.flatMap((segment) => {
						const patches = buildGraphEditorCurvePatches({
							context: segment.context,
							cubicBezier: nextValue,
							referenceSpanValue: segment.referenceSpanValue,
						});
						if (!patches) {
							return [];
						}

						return segment.allContexts.flatMap((context) =>
							patches.map(({ keyframeId, patch }) => ({
								trackId: state.trackId,
								elementId: state.elementId,
								propertyPath: segment.propertyPath,
								componentKey: context.componentKey,
								keyframeId,
								patch,
							})),
						);
					}),
				})
				.catch((error) => {
					editor.timeline.discardPreview();
					if (commitAnchor)
						editor.playback.seek({ time: commitAnchor.playhead });
					console.error("Timeline mutation failed:", error);
				});
			hasPreviewRef.current = false;
			speedPreviewAnchorRef.current = null;
		},
		[editor, state, movementSelection, t],
	);

	return {
		open,
		onOpenChange: handleOpenChange,
		canOpen: state.status === "ready",
		state,
		onActiveComponentKeyChange: handleActiveComponentKeyChange,
		onPreviewValue: handlePreviewValue,
		onCommitValue: handleCommitValue,
		onCancelPreview: discardPreview,
	};
}
