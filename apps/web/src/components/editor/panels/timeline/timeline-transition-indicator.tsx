"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TrackTransition, VideoTrack } from "@/lib/timeline/types";
import { timelineTimeToPixels } from "@/lib/timeline/pixel-utils";
import { getTimelinePixelsPerSecond } from "@/lib/timeline/pixel-utils";
import { TIMELINE_LAYERS } from "./layers";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { toast } from "sonner";

const MIN_TRANSITION_DURATION = Math.round(TICKS_PER_SECOND * 0.1);

interface TimelineTransitionIndicatorProps {
	transition: TrackTransition;
	track: VideoTrack;
	zoomLevel: number;
	isSelected: boolean;
	onSelect: () => void;
}

export function TimelineTransitionIndicator({
	transition,
	track,
	zoomLevel,
	isSelected,
	onSelect,
}: TimelineTransitionIndicatorProps) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const [resizing, setResizing] = useState(false);
	const [previewDuration, setPreviewDuration] = useState(transition.duration);
	const resizeRef = useRef<{
		startX: number;
		startDuration: number;
		maxDuration: number;
		proposal: number;
		effectivePreviewDuration: number;
	} | null>(null);

	const elementA = useMemo(
		() => track.elements.find((el) => el.id === transition.elementAId),
		[track.elements, transition.elementAId],
	);
	const elementB = useMemo(
		() => track.elements.find((el) => el.id === transition.elementBId),
		[track.elements, transition.elementBId],
	);

	const handleClick = useCallback(
		(event: React.MouseEvent) => {
			event.stopPropagation();
			onSelect();
		},
		[onSelect],
	);

	const handleMouseDown = useCallback((event: React.MouseEvent) => {
		event.stopPropagation();
	}, []);

	const handleResizeStart = useCallback(
		(event: React.MouseEvent) => {
			event.stopPropagation();
			event.preventDefault();
			if (!elementA || !elementB) return;
			const maxDuration = Math.min(
				elementA.duration as number,
				elementB.duration as number,
			);
			resizeRef.current = {
				startX: event.clientX,
				startDuration: transition.duration,
				maxDuration,
				proposal: transition.duration,
				effectivePreviewDuration: transition.duration,
			};
			setResizing(true);
		},
		[transition.duration, elementA, elementB],
	);

	useEffect(() => {
		if (!resizing) setPreviewDuration(transition.duration);
	}, [resizing, transition.duration]);

	useEffect(() => {
		if (!resizing) return;

		const handleMouseMove = (event: MouseEvent) => {
			if (!resizeRef.current) return;
			const deltaPx = resizeRef.current.startX - event.clientX;
			const pxPerSecond = getTimelinePixelsPerSecond({ zoomLevel });
			const deltaTicks = (deltaPx / pxPerSecond) * TICKS_PER_SECOND;
			const proposal = resizeRef.current.startDuration + deltaTicks;
			resizeRef.current.proposal = proposal;
			// Preview geometry only; the canonical edit clamps current clip spans.
			const effectivePreviewDuration = Math.round(
				Math.max(
					MIN_TRANSITION_DURATION,
					Math.min(resizeRef.current.maxDuration, proposal),
				),
			);
			resizeRef.current.effectivePreviewDuration = effectivePreviewDuration;
			setPreviewDuration(effectivePreviewDuration);
		};

		const handleMouseUp = async () => {
			const duration = resizeRef.current?.proposal;
			const effectivePreviewDuration =
				resizeRef.current?.effectivePreviewDuration;
			resizeRef.current = null;
			setResizing(false);
			try {
				if (
					duration !== undefined &&
					effectivePreviewDuration !== transition.duration
				) {
					const result = await editor.timeline.setTransitionDuration({
						target: {
							mode: "exact",
							sourceTrackId: track.id,
							transitionId: transition.id,
						},
						duration,
						policy: "drag",
					});
					if (result.status === "failed") toast.error(result.error.message);
				}
			} catch (error) {
				console.error("Failed to commit transition resize:", error);
				toast.error(error instanceof Error ? error.message : String(error));
			}
		};

		window.addEventListener("mousemove", handleMouseMove);
		window.addEventListener("mouseup", handleMouseUp);
		return () => {
			window.removeEventListener("mousemove", handleMouseMove);
			window.removeEventListener("mouseup", handleMouseUp);
		};
	}, [
		resizing,
		zoomLevel,
		editor,
		track.id,
		transition.id,
		transition.duration,
	]);

	if (!elementA || !elementB) return null;

	const transitionStart =
		(elementA.startTime as number) +
		(elementA.duration as number) -
		previewDuration;
	const left = timelineTimeToPixels({ time: transitionStart, zoomLevel });
	const width = timelineTimeToPixels({
		time: previewDuration,
		zoomLevel,
	});

	return (
		<div
			className={`absolute top-0 bottom-0 flex items-center justify-center cursor-pointer ${
				isSelected
					? "bg-primary/20 ring-1.5 ring-primary"
					: "bg-white/10 hover:bg-white/20"
			}`}
			style={{
				left: `${left}px`,
				width: `${Math.max(width, 4)}px`,
				zIndex: TIMELINE_LAYERS.transitionIndicator,
			}}
		>
			<button
				type="button"
				aria-label={t("timeline.transition_aria", { type: transition.type })}
				aria-pressed={isSelected}
				data-testid="timeline-transition-indicator"
				data-transition-id={transition.id}
				data-track-id={track.id}
				className="absolute inset-0 flex w-full items-center justify-center"
				onClick={handleClick}
				onMouseDown={handleMouseDown}
				onKeyDown={(event) => {
					if (event.key === "Enter" || event.key === " ")
						event.stopPropagation();
				}}
			>
				<svg
					aria-hidden="true"
					width="12"
					height="12"
					viewBox="0 0 12 12"
					className="text-white/70 shrink-0"
				>
					<path d="M6 1 L11 6 L6 11 L1 6 Z" fill="currentColor" />
				</svg>
			</button>

			{isSelected && (
				<button
					type="button"
					aria-label={t("timeline.resize_transition_duration")}
					data-testid="timeline-transition-resize-handle"
					className="absolute top-0 bottom-0 -left-1 w-2 cursor-w-resize z-10"
					onMouseDown={handleResizeStart}
					onClick={(e) => e.stopPropagation()}
				/>
			)}
		</div>
	);
}
