"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { VideoElement } from "@/lib/timeline/types";
import type { MovementRange } from "@rimecut/api";
import { useMovementStore } from "@/stores/movement-store";
import { updateMovementRange, removeMovementRange } from "@/lib/movement";
import { useT } from "@/lib/i18n";
import { cn } from "@/utils/ui";
import { toast } from "sonner";
import { GraphEditorPopover } from "./graph-editor/popover";
import { PopoverTrigger } from "@/components/ui/popover";
import type { NormalizedCubicBezier } from "@/lib/animation/types";
import { HugeiconsIcon } from "@hugeicons/react";
import { Rotate01Icon, Delete02Icon } from "@hugeicons/core-free-icons";
import { MovementSettings } from "./movement-settings";

interface MovementLaneProps {
	element: VideoElement;
	trackId: string;
	zoomLevel: number;
	elementWidth: number;
}

interface DragState {
	movementId: string;
	kind: "move" | "resize-left" | "resize-right";
	startX: number;
	initialStartTime: number;
	initialDuration: number;
	currentStartTime: number;
	currentDuration: number;
}

export function MovementLane({
	element,
	trackId,
	elementWidth,
}: MovementLaneProps) {
	const movements = element.movements ?? [];
	const t = useT("editor.panels");
	const { selectedMovementId, selectedElementRef, selectMovement } =
		useMovementStore();
	const [dragState, setDragState] = useState<DragState | null>(null);

	const isElementSelected =
		selectedElementRef?.trackId === trackId &&
		selectedElementRef?.elementId === element.id;

	const sortedMovements = useMemo(
		() => [...movements].sort((a, b) => a.startTime - b.startTime),
		[movements],
	);

	// Handle pointer move during drag / resize
	useEffect(() => {
		if (!dragState) return;

		const handlePointerMove = (e: globalThis.PointerEvent) => {
			const deltaPx = e.clientX - dragState.startX;
			const deltaTicks =
				(deltaPx / Math.max(1, elementWidth)) * element.duration;

			if (dragState.kind === "move") {
				const startTime = Math.round(dragState.initialStartTime + deltaTicks);
				setDragState((previous) =>
					previous ? { ...previous, currentStartTime: startTime } : null,
				);
			} else if (dragState.kind === "resize-left") {
				const startTime = Math.round(dragState.initialStartTime + deltaTicks);
				const duration =
					dragState.initialStartTime + dragState.initialDuration - startTime;
				setDragState((previous) =>
					previous
						? {
								...previous,
								currentStartTime: startTime,
								currentDuration: duration,
							}
						: null,
				);
			} else {
				const duration = Math.round(dragState.initialDuration + deltaTicks);
				setDragState((previous) =>
					previous ? { ...previous, currentDuration: duration } : null,
				);
			}
		};

		const handlePointerUp = async () => {
			const finalDrag = dragState;
			setDragState(null);

			if (
				finalDrag.currentStartTime !== finalDrag.initialStartTime ||
				finalDrag.currentDuration !== finalDrag.initialDuration
			) {
				try {
					await updateMovementRange({
						trackId,
						elementId: element.id,
						movementId: finalDrag.movementId,
						timingPolicy: finalDrag.kind,
						patch:
							finalDrag.kind === "resize-right"
								? { duration: finalDrag.currentDuration }
								: { startTime: finalDrag.currentStartTime },
					});
				} catch (error) {
					toast.error(
						error instanceof Error
							? error.message
							: t("assets.movement.error_update"),
					);
				}
			}
		};

		window.addEventListener("pointermove", handlePointerMove);
		window.addEventListener("pointerup", handlePointerUp);
		return () => {
			window.removeEventListener("pointermove", handlePointerMove);
			window.removeEventListener("pointerup", handlePointerUp);
		};
	}, [dragState, element.duration, element.id, elementWidth, t, trackId]);

	if (movements.length === 0) return null;

	return (
		<div
			data-testid="timeline-movement-lane"
			className="absolute inset-x-0 bottom-0 h-5 z-20 pointer-events-auto bg-black/40 backdrop-blur-xs border-t border-cyan-500/30 flex items-center select-none"
		>
			{sortedMovements.map((range) => {
				const isDraggingThis = dragState?.movementId === range.id;
				const displayStart = isDraggingThis
					? dragState.currentStartTime
					: range.startTime;
				const displayDuration = isDraggingThis
					? dragState.currentDuration
					: range.duration;

				const leftPx = (displayStart / element.duration) * elementWidth;
				const widthPx = Math.max(
					18,
					(displayDuration / element.duration) * elementWidth,
				);
				const isSelected = isElementSelected && selectedMovementId === range.id;

				return (
					<MovementRangeItem
						key={range.id}
						range={range}
						element={element}
						trackId={trackId}
						elementId={element.id}
						leftPx={leftPx}
						widthPx={widthPx}
						isSelected={isSelected}
						label={t(range.label)}
						onSelect={() =>
							selectMovement({ trackId, elementId: element.id }, range.id)
						}
						onStartDrag={(kind, startX) =>
							setDragState({
								movementId: range.id,
								kind,
								startX,
								initialStartTime: range.startTime,
								initialDuration: range.duration,
								currentStartTime: range.startTime,
								currentDuration: range.duration,
							})
						}
						onDelete={async () => {
							try {
								await removeMovementRange({
									trackId,
									elementId: element.id,
									movementId: range.id,
								});
							} catch (error) {
								toast.error(
									error instanceof Error
										? error.message
										: t("assets.movement.error_remove"),
								);
							}
						}}
					/>
				);
			})}
		</div>
	);
}

function MovementRangeItem({
	range,
	element,
	trackId,
	elementId,
	leftPx,
	widthPx,
	isSelected,
	label,
	onSelect,
	onStartDrag,
	onDelete,
}: {
	range: MovementRange;
	element: VideoElement;
	trackId: string;
	elementId: string;
	leftPx: number;
	widthPx: number;
	isSelected: boolean;
	label: string;
	onSelect: () => void;
	onStartDrag: (
		kind: "move" | "resize-left" | "resize-right",
		startX: number,
	) => void;
	onDelete: () => Promise<void>;
}) {
	const t = useT("editor.panels");
	const durationSec = (range.duration / 120_000).toFixed(1);

	// Multi-segment and multi-channel component options
	const componentOptions = useMemo(() => {
		const options: Array<{
			key: string;
			label: string;
			channelKey: string;
			segmentIndex: number;
		}> = [];
		for (const [channelKey, keys] of Object.entries(range.channels)) {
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
				options.push({
					key: segKey,
					label: segLabel,
					channelKey,
					segmentIndex: i,
				});
			}
		}
		options.push({
			key: "transition",
			label: t("assets.movement.transition_curve"),
			channelKey: "transition",
			segmentIndex: 0,
		});
		return options;
	}, [range.channels, t]);

	const [activeComponentKey, setActiveComponentKey] = useState<string>(
		() => componentOptions[0]?.key ?? "",
	);
	const [graphOpen, setGraphOpen] = useState(false);

	// Keep activeComponentKey valid when componentOptions change
	useEffect(() => {
		if (!componentOptions.some((opt) => opt.key === activeComponentKey)) {
			setActiveComponentKey(componentOptions[0]?.key ?? "");
		}
	}, [componentOptions, activeComponentKey]);

	const activeSegment = useMemo(() => {
		return (
			componentOptions.find((opt) => opt.key === activeComponentKey) ??
			componentOptions[0] ??
			null
		);
	}, [componentOptions, activeComponentKey]);

	const currentEasing = useMemo<NormalizedCubicBezier>(() => {
		if (!activeSegment) return [0, 0, 1, 1];
		if (activeSegment.key === "transition")
			return [...(range.transitionEasing ?? [0.42, 0, 0.58, 1])];
		const keys = range.channels[activeSegment.channelKey];
		const easing = keys?.[activeSegment.segmentIndex]?.easing;
		if (easing && Array.isArray(easing) && easing.length === 4) {
			return easing as NormalizedCubicBezier;
		}
		return [0, 0, 1, 1];
	}, [activeSegment, range.channels, range.transitionEasing]);

	const handleCommitCurve = useCallback(
		async (newCurve: NormalizedCubicBezier) => {
			if (!activeSegment) return;
			try {
				if (activeSegment.key === "transition") {
					await updateMovementRange({
						trackId,
						elementId,
						movementId: range.id,
						transitionEasing: newCurve,
					});
				} else {
					const { channelKey, segmentIndex } = activeSegment;
					await updateMovementRange({
						trackId,
						elementId,
						movementId: range.id,
						channelCurve: {
							propertyPath: channelKey,
							segmentIndex,
							easing: [newCurve[0], newCurve[1], newCurve[2], newCurve[3]],
						},
					});
				}
			} catch (error) {
				toast.error(
					error instanceof Error
						? error.message
						: t("assets.movement.error_easing"),
				);
			}
		},
		[activeSegment, elementId, range.id, t, trackId],
	);

	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				e.stopPropagation();
				onSelect();
			} else if (e.key === "Delete" || e.key === "Backspace") {
				e.preventDefault();
				e.stopPropagation();
				void onDelete();
			} else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
				e.preventDefault();
				e.stopPropagation();
				const delta = e.key === "ArrowLeft" ? -4000 : 4000;
				const newStart = range.startTime + delta;
				void updateMovementRange({
					trackId,
					elementId,
					movementId: range.id,
					patch: { startTime: newStart },
					timingPolicy: "nudge",
				}).catch((err) =>
					toast.error(
						err instanceof Error
							? err.message
							: t("assets.movement.error_update"),
					),
				);
			}
		},
		[elementId, onDelete, onSelect, range.id, range.startTime, t, trackId],
	);

	return (
		<fieldset
			data-testid="timeline-movement-range"
			aria-label={t("timeline.movement.range_aria", {
				label,
				duration: durationSec,
			})}
			className={cn(
				"group absolute top-0.5 bottom-0.5 rounded flex items-center justify-between overflow-hidden cursor-grab active:cursor-grabbing text-[10px] font-medium transition-shadow px-1 outline-none",
				isSelected
					? "bg-cyan-500/35 border border-cyan-400 text-white ring-1 ring-cyan-400/80 shadow-xs"
					: "bg-cyan-950/70 border border-cyan-500/40 text-cyan-200 hover:bg-cyan-900/70 hover:border-cyan-400/60",
			)}
			style={{
				left: `${leftPx}px`,
				width: `${widthPx}px`,
			}}
		>
			<button
				type="button"
				aria-label={t("timeline.movement.select_range_aria", { label })}
				className="absolute inset-0 cursor-grab active:cursor-grabbing"
				onClick={(e) => {
					e.stopPropagation();
					onSelect();
				}}
				onKeyDown={handleKeyDown}
				onPointerDown={(e) => {
					if (e.button !== 0) return;
					e.stopPropagation();
					onSelect();
					onStartDrag("move", e.clientX);
				}}
			/>
			{/* Left resize handle */}
			<div
				className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-cyan-400/40 z-10"
				onPointerDown={(e) => {
					if (e.button !== 0) return;
					e.stopPropagation();
					onSelect();
					onStartDrag("resize-left", e.clientX);
				}}
			/>

			{/* Label and Info */}
			<div className="flex items-center gap-1 min-w-0 overflow-hidden pointer-events-none">
				<HugeiconsIcon
					icon={Rotate01Icon}
					className="size-2.5 shrink-0 text-cyan-400"
				/>
				<span className="truncate text-[9px] leading-none">{label}</span>
			</div>

			{/* Right actions: Curve Editor Popover + Delete button */}
			{/* Stop pointer/mouse propagation so actions do NOT start dragging the range */}
			<div
				role="toolbar"
				aria-label={t("timeline.movement.actions_aria")}
				className="flex items-center gap-0.5 shrink-0 ml-1 z-20"
				onPointerDown={(e) => e.stopPropagation()}
				onMouseDown={(e) => e.stopPropagation()}
				onKeyDown={(e) => e.stopPropagation()}
			>
				<MovementSettings range={range} element={element} trackId={trackId} />
				{/* Curve easing button */}
				<GraphEditorPopover
					open={graphOpen}
					onOpenChange={setGraphOpen}
					value={currentEasing}
					message={t("assets.movement.curve_title")}
					componentOptions={componentOptions}
					activeComponentKey={activeComponentKey}
					onActiveComponentKeyChange={setActiveComponentKey}
					onCommitValue={handleCommitCurve}
				>
					<PopoverTrigger asChild>
						<button
							type="button"
							tabIndex={0}
							data-testid="movement-curve-button"
							aria-label={t("assets.movement.curve_edit_tooltip")}
							title={t("assets.movement.curve_edit_tooltip")}
							className="size-3.5 flex items-center justify-center rounded text-cyan-300 hover:text-white hover:bg-cyan-600/50 cursor-pointer focus:outline-none focus:ring-1 focus:ring-cyan-300"
							onPointerDown={(e) => e.stopPropagation()}
							onMouseDown={(e) => e.stopPropagation()}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									e.stopPropagation();
									setGraphOpen((prev) => !prev);
								}
							}}
						>
							<svg
								className="size-2.5"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2"
							>
								<title>{t("assets.movement.curve_edit_tooltip")}</title>
								<path d="M3 20 C 8 20, 8 4, 21 4" />
							</svg>
						</button>
					</PopoverTrigger>
				</GraphEditorPopover>

				{/* Delete button (visible on hover or when selected) */}
				{isSelected && (
					<button
						type="button"
						tabIndex={0}
						data-testid="movement-delete-button"
						aria-label={t("assets.movement.delete_range_tooltip")}
						title={t("assets.movement.delete_range_tooltip")}
						className="size-3.5 flex items-center justify-center rounded text-cyan-300 hover:text-destructive hover:bg-white/10 cursor-pointer focus:outline-none focus:ring-1 focus:ring-destructive"
						onPointerDown={(e) => e.stopPropagation()}
						onMouseDown={(e) => e.stopPropagation()}
						onClick={(e) => {
							e.stopPropagation();
							void onDelete();
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								e.stopPropagation();
								void onDelete();
							}
						}}
					>
						<HugeiconsIcon icon={Delete02Icon} className="size-2.5" />
					</button>
				)}
			</div>

			{/* Right resize handle */}
			<div
				className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-cyan-400/40 z-10"
				onPointerDown={(e) => {
					if (e.button !== 0) return;
					e.stopPropagation();
					onSelect();
					onStartDrag("resize-right", e.clientX);
				}}
			/>
		</fieldset>
	);
}
