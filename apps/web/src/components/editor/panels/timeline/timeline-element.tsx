"use client";

import { createContext, useContext } from "react";
import { useEditor } from "@/hooks/use-editor";
import { useAssetsPanelStore } from "@/stores/assets-panel-store";
import { AudioWaveform, WAVEFORM_GAIN_SAMPLE_COUNT } from "./audio-waveform";
import { AudioVolumeLine } from "./audio-volume-line";
import { useElementPreview } from "@/hooks/use-element-preview";
import {
	useThumbnailStrip,
	useThumbnailVisibility,
} from "@/hooks/use-thumbnail-strip";
import { TimelineFilmstrip } from "./timeline-filmstrip";
import { ClipStatusBands } from "./clip-status-bands";
import { stitchedFilmstripCover } from "@/services/thumbnail-cache/service";
import { MovementLane } from "./movement-lane";
import {
	useKeyframeDrag,
	type KeyframeDragState,
} from "@/hooks/timeline/element/use-keyframe-drag";
import { useKeyframeSelection } from "@/hooks/timeline/element/use-keyframe-selection";
import { useKeyframeBoxSelect } from "@/hooks/timeline/element/use-keyframe-box-select";
import { SelectionBox } from "@/lib/selection/selection-box";
import { getElementKeyframes } from "@/lib/animation";
import {
	canElementHaveAudio,
	canElementBeHidden,
	hasMediaId,
	timelineTimeToPixels,
	timelineTimeToSnappedPixels,
} from "@/lib/timeline";
import { getTrackHeight } from "./track-layout";
import { getTimelineElementClassName, TIMELINE_TRACK_THEME } from "./theme";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type {
	TimelineElement as TimelineElementType,
	TimelineTrack,
	ElementDragView,
	VideoElement,
	ImageElement,
	AudioElement,
	TemplateClipElement,
} from "@/lib/timeline";
import type { MediaAsset } from "@/lib/media/types";
import { mediaSupportsAudio } from "@/lib/media/media-utils";
import { getAssetThumbnailUrl } from "@/lib/media/thumbnail";
import {
	canToggleSourceAudio,
	isSourceAudioSeparated,
} from "@/lib/timeline/audio-separation";
import { buildWaveformGainSamples } from "@/lib/timeline/audio-state";
import { getTimelinePixelsPerSecond } from "@/lib/timeline";
import { buildWaveformSourceKey } from "@/lib/media/waveform-summary";
import { addMediaTime, TICKS_PER_SECOND, type MediaTime } from "@/lib/wasm";
import {
	getActionDefinition,
	type TAction,
	type TActionWithOptionalArgs,
	invokeAction,
} from "@/lib/actions";
import { useElementSelection } from "@/hooks/timeline/element/use-element-selection";
import { resolveStickerId } from "@/lib/stickers";
import { getGaugeDefinition } from "@/lib/gauge/gauge-catalog";
import { useT } from "@/lib/i18n";
import { buildGraphicPreviewUrl } from "@/lib/graphics";
import { pickTemplateClipVideo } from "@/lib/templates/preview-source";
import Image from "next/image";
import {
	ScissorIcon,
	Delete02Icon,
	Copy01Icon,
	ViewIcon,
	ViewOffSlashIcon,
	VolumeHighIcon,
	VolumeOffIcon,
	VolumeMute02Icon,
	Search01Icon,
	Exchange01Icon,
	KeyframeIcon,
	MagicWand05Icon,
	ColorsIcon,
	PackageIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { uppercase } from "@/utils/string";
import { useMemo, useRef, type ComponentProps, type ReactNode } from "react";
import type {
	SelectedKeyframeRef,
	ElementKeyframe,
} from "@/lib/animation/types";
import { cn } from "@/utils/ui";
import { usePropertiesStore } from "@/components/editor/panels/properties/stores/properties-store";
import { getTrackTypeForElementType } from "@/lib/timeline/placement/compatibility";
import { useTimelineStore } from "@/stores/timeline-store";
import { KEYFRAME_LANE_HEIGHT_PX } from "./layout";
import {
	getExpandedRows,
	getExpansionHeight,
	type ExpandedRow,
} from "./expanded-layout";

const KEYFRAME_INDICATOR_MIN_WIDTH_PX = 40;
const ELEMENT_RING_WIDTH_PX = 1.5;

const PixelsPerSecondContext = createContext<number | null>(null);
/** Aspect ratio for the legacy single-frame fallback (repeat-x mode). */
const FALLBACK_TILE_ASPECT_RATIO = 16 / 9;

interface KeyframeIndicator {
	time: MediaTime;
	offsetPx: number;
	keyframes: SelectedKeyframeRef[];
}

export function buildKeyframeIndicator({
	keyframe,
	trackId,
	elementId,
	displayedStartTime,
	zoomLevel,
	elementLeft,
}: {
	keyframe: ElementKeyframe;
	trackId: string;
	elementId: string;
	displayedStartTime: MediaTime;
	zoomLevel: number;
	elementLeft: number;
}): {
	time: MediaTime;
	offsetPx: number;
	keyframeRef: SelectedKeyframeRef;
} {
	const keyframeRef = {
		trackId,
		elementId,
		propertyPath: keyframe.propertyPath,
		keyframeId: keyframe.id,
	};
	const keyframeLeft = timelineTimeToSnappedPixels({
		time: displayedStartTime + keyframe.time,
		zoomLevel,
	});
	return {
		time: keyframe.time,
		offsetPx: keyframeLeft - elementLeft,
		keyframeRef,
	};
}

export function getKeyframeIndicators({
	keyframes,
	trackId,
	elementId,
	displayedStartTime,
	zoomLevel,
	elementLeft,
	elementWidth,
}: {
	keyframes: ElementKeyframe[];
	trackId: string;
	elementId: string;
	displayedStartTime: MediaTime;
	zoomLevel: number;
	elementLeft: number;
	elementWidth: number;
}): KeyframeIndicator[] {
	if (elementWidth < KEYFRAME_INDICATOR_MIN_WIDTH_PX) {
		return [];
	}

	const keyframesByTime = new Map<number, KeyframeIndicator>();
	for (const keyframe of keyframes) {
		const indicator = buildKeyframeIndicator({
			keyframe,
			trackId,
			elementId,
			displayedStartTime,
			zoomLevel,
			elementLeft,
		});
		const existingIndicator = keyframesByTime.get(indicator.time);
		if (!existingIndicator) {
			keyframesByTime.set(indicator.time, {
				time: indicator.time,
				offsetPx: indicator.offsetPx,
				keyframes: [indicator.keyframeRef],
			});
			continue;
		}

		existingIndicator.keyframes.push(indicator.keyframeRef);
	}

	return [...keyframesByTime.values()].sort((a, b) => a.time - b.time);
}

export function getDisplayShortcut({ action }: { action: TAction }) {
	const { defaultShortcuts } = getActionDefinition({ action });
	if (!defaultShortcuts?.length) {
		return "";
	}

	return uppercase({
		string: defaultShortcuts[0].replace("+", " "),
	});
}

interface TimelineElementProps {
	element: TimelineElementType;
	track: TimelineTrack;
	zoomLevel: number;
	isSelected: boolean;
	onResizeStart: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
		track: TimelineTrack;
		side: "left" | "right";
	}) => void;
	onElementMouseDown: (
		event: React.MouseEvent,
		element: TimelineElementType,
	) => void;
	onElementClick: (
		event: React.MouseEvent,
		element: TimelineElementType,
	) => void;
	dragView: ElementDragView;
	isDropTarget?: boolean;
}

export function TimelineElement({
	element,
	track,
	zoomLevel,
	isSelected,
	onResizeStart,
	onElementMouseDown,
	onElementClick,
	dragView,
	isDropTarget = false,
}: TimelineElementProps) {
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const activeScene = useEditor((e) => e.scenes.getActiveSceneOrNull());
	const { selectedElements } = useElementSelection();
	const requestRevealMedia = useAssetsPanelStore((s) => s.requestRevealMedia);
	const { renderElement } = useElementPreview({
		trackId: track.id,
		elementId: element.id,
		fallback: element,
	});

	let mediaAsset: MediaAsset | null = null;

	if (hasMediaId(element)) {
		mediaAsset =
			mediaAssets.find((asset) => asset.id === element.mediaId) ?? null;
	}

	const hasAudio = mediaSupportsAudio({ media: mediaAsset });

	const isCurrentElementSelected = selectedElements.some(
		(selected) =>
			selected.elementId === element.id && selected.trackId === track.id,
	);

	const isDragging = dragView.kind === "dragging";
	const dragTimeOffset = isDragging
		? dragView.memberTimeOffsets.get(element.id)
		: undefined;
	const isBeingDragged = dragTimeOffset !== undefined;
	const dragOffsetY =
		dragView.kind === "dragging" && isBeingDragged
			? dragView.currentMouseY - dragView.startMouseY
			: 0;
	const elementStartTime =
		dragView.kind === "dragging" && dragTimeOffset !== undefined
			? addMediaTime({ a: dragView.currentTime, b: dragTimeOffset })
			: renderElement.startTime;
	const displayedStartTime = elementStartTime;
	const displayedDuration = renderElement.duration;
	const elementWidth = timelineTimeToPixels({
		time: displayedDuration,
		zoomLevel,
	});
	const timelinePixelsPerSecond = getTimelinePixelsPerSecond({ zoomLevel });
	const elementLeft = timelineTimeToSnappedPixels({
		time: displayedStartTime,
		zoomLevel,
	});
	const keyframeIndicators = isSelected
		? getKeyframeIndicators({
				keyframes: getElementKeyframes({ element: renderElement }),
				trackId: track.id,
				elementId: element.id,
				displayedStartTime,
				zoomLevel,
				elementLeft,
				elementWidth,
			})
		: [];

	const {
		keyframeDragState,
		handleKeyframeMouseDown,
		handleKeyframeClick,
		getVisualOffsetPx,
	} = useKeyframeDrag({ zoomLevel, element, displayedStartTime });

	const elementKeyframes = getElementKeyframes({
		element: renderElement,
	});

	const isExpanded = useTimelineStore((s) =>
		s.expandedElementIds.has(element.id),
	);
	const toggleElementExpanded = useTimelineStore(
		(s) => s.toggleElementExpanded,
	);
	const t = useT("editor.panels");
	const expandedRows = useMemo(
		() => (isExpanded ? getExpandedRows({ element: renderElement }) : []),
		[isExpanded, renderElement],
	);

	const {
		containerRef: expandedLanesRef,
		selectionBox: keyframeSelectionBox,
		isBoxSelecting: isKeyframeBoxSelecting,
		handleExpandedAreaMouseDown,
		handleExpandedAreaClick,
	} = useKeyframeBoxSelect({
		trackId: track.id,
		elementId: element.id,
		rows: expandedRows,
		keyframes: elementKeyframes,
		displayedStartTime,
		zoomLevel,
		elementLeft,
	});

	const handleRevealInMedia = ({ event }: { event: React.MouseEvent }) => {
		event.stopPropagation();
		if (hasMediaId(element)) {
			requestRevealMedia(element.mediaId);
		}
	};

	const isMuted =
		canElementHaveAudio(element) && element.params?.muted === true;
	const canToggleCurrentSourceAudio =
		selectedElements.length === 1 &&
		isCurrentElementSelected &&
		canToggleSourceAudio(element, mediaAsset);
	const isElementSourceAudioSeparated =
		element.type === "video" && isSourceAudioSeparated({ element });
	const sourceAudioLabel = isElementSourceAudioSeparated
		? t("timeline.recover_audio")
		: t("timeline.extract_audio");
	const hasKeyframes = elementKeyframes.length > 0;

	const canReplaceMedia =
		element.type === "template-clip"
			? true
			: (element.type === "video" || element.type === "image") &&
				!!activeScene?.templateMeta;

	const expansionHeight = getExpansionHeight({ rows: expandedRows });
	const baseTrackHeight = getTrackHeight({ type: track.type });

	const expandedContent =
		isExpanded && expandedRows.length > 0 ? (
			<ExpandedKeyframeLanes
				rows={expandedRows}
				keyframes={elementKeyframes}
				trackId={track.id}
				elementId={element.id}
				displayedStartTime={displayedStartTime}
				zoomLevel={zoomLevel}
				elementLeft={elementLeft}
				keyframeDragState={keyframeDragState}
				onKeyframeMouseDown={handleKeyframeMouseDown}
				onKeyframeClick={handleKeyframeClick}
				getVisualOffsetPx={getVisualOffsetPx}
				containerRef={expandedLanesRef}
				onLaneMouseDown={handleExpandedAreaMouseDown}
				onLaneClick={handleExpandedAreaClick}
				selectionBox={keyframeSelectionBox}
				isBoxSelecting={isKeyframeBoxSelecting}
			/>
		) : null;

	return (
		<PixelsPerSecondContext.Provider value={timelinePixelsPerSecond}>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div
						className="absolute top-0 select-none"
						data-testid="timeline-element"
						style={{
							left: `${elementLeft}px`,
							width: `${elementWidth}px`,
							height:
								expandedRows.length > 0
									? `${baseTrackHeight + expansionHeight}px`
									: "100%",
							transform:
								isDragging && isBeingDragged
									? `translate3d(0, ${dragOffsetY}px, 0)`
									: undefined,
						}}
					>
						<ElementInner
							element={element}
							displayElement={renderElement}
							track={track}
							isSelected={isSelected}
							isExpanded={expandedRows.length > 0}
							baseTrackHeight={baseTrackHeight}
							expandedContent={expandedContent}
							onElementClick={onElementClick}
							onElementMouseDown={onElementMouseDown}
							onResizeStart={onResizeStart}
							isDropTarget={isDropTarget}
						/>
						{element.type === "video" && (
							<ClipStatusBands
								element={element}
								mediaAsset={mediaAsset ?? undefined}
								selected={isCurrentElementSelected}
							/>
						)}
						{isSelected && (
							<div
								className="pointer-events-none absolute inset-x-0 top-0 overflow-hidden"
								style={{ height: `${baseTrackHeight}px` }}
							>
								<KeyframeIndicators
									indicators={keyframeIndicators}
									dragState={keyframeDragState}
									displayedStartTime={displayedStartTime}
									elementLeft={elementLeft}
									onKeyframeMouseDown={handleKeyframeMouseDown}
									onKeyframeClick={handleKeyframeClick}
									getVisualOffsetPx={getVisualOffsetPx}
								/>
							</div>
						)}
						{element.type === "video" && (
							<div
								className="absolute top-0 overflow-hidden"
								style={{
									left: `${ELEMENT_RING_WIDTH_PX}px`,
									right: `${ELEMENT_RING_WIDTH_PX}px`,
									height: `${baseTrackHeight}px`,
									pointerEvents: "none",
								}}
							>
								<MovementLane
									element={element}
									trackId={track.id}
									zoomLevel={zoomLevel}
									elementWidth={elementWidth - ELEMENT_RING_WIDTH_PX * 2}
								/>
							</div>
						)}
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent className="w-64">
					<ActionMenuItem
						action="split"
						icon={<HugeiconsIcon icon={ScissorIcon} />}
					>
						{t("timeline.element_menu.split")}
					</ActionMenuItem>
					<CopyMenuItem />
					{selectedElements.length === 1 && (
						<ActionMenuItem
							action="duplicate-selected"
							icon={<HugeiconsIcon icon={Copy01Icon} />}
						>
							{t("timeline.element_menu.duplicate")}
						</ActionMenuItem>
					)}
					{canElementHaveAudio(element) && hasAudio && (
						<MuteMenuItem
							isMultipleSelected={selectedElements.length > 1}
							isCurrentElementSelected={isCurrentElementSelected}
							isMuted={isMuted}
						/>
					)}
					{canToggleCurrentSourceAudio && (
						<ContextMenuItem
							icon={
								<HugeiconsIcon
									icon={
										isElementSourceAudioSeparated ? ScissorIcon : ScissorIcon
									}
								/>
							}
							onClick={(event: React.MouseEvent) => {
								event.stopPropagation();
								invokeAction("toggle-source-audio");
							}}
						>
							{sourceAudioLabel}
						</ContextMenuItem>
					)}
					{canElementBeHidden(element) && (
						<VisibilityMenuItem
							element={element}
							isMultipleSelected={selectedElements.length > 1}
							isCurrentElementSelected={isCurrentElementSelected}
						/>
					)}
					{hasKeyframes && (
						<ContextMenuItem
							icon={<HugeiconsIcon icon={KeyframeIcon} />}
							onClick={(event: React.MouseEvent) => {
								event.stopPropagation();
								toggleElementExpanded(element.id);
							}}
						>
							{isExpanded
								? t("timeline.element_menu.collapse_keyframes")
								: t("timeline.element_menu.expand_keyframes")}
						</ContextMenuItem>
					)}
					{selectedElements.length === 1 && hasMediaId(element) && (
						<ContextMenuItem
							icon={<HugeiconsIcon icon={Search01Icon} />}
							onClick={(event: React.MouseEvent) =>
								handleRevealInMedia({ event })
							}
						>
							{t("timeline.element_menu.reveal_media")}
						</ContextMenuItem>
					)}
					{selectedElements.length === 1 && canReplaceMedia && (
						<ContextMenuItem
							icon={<HugeiconsIcon icon={Exchange01Icon} />}
							onClick={(event: React.MouseEvent) => {
								event.stopPropagation();
								const { setActiveTab } = usePropertiesStore.getState();
								if (element.type === "template-clip") {
									setActiveTab("template-clip", "template");
								} else {
									setActiveTab(element.type, "media");
								}
							}}
						>
							{t("timeline.element_menu.replace_media")}
						</ContextMenuItem>
					)}
					<ContextMenuSeparator />
					<DeleteMenuItem
						isMultipleSelected={selectedElements.length > 1}
						isCurrentElementSelected={isCurrentElementSelected}
						elementType={element.type}
						selectedCount={selectedElements.length}
					/>
				</ContextMenuContent>
			</ContextMenu>
		</PixelsPerSecondContext.Provider>
	);
}

function ElementInner({
	element,
	displayElement,
	track,
	isSelected,
	isExpanded,
	baseTrackHeight,
	expandedContent,
	onElementClick,
	onElementMouseDown,
	onResizeStart,
	isDropTarget = false,
}: {
	element: TimelineElementType;
	displayElement?: TimelineElementType;
	track: TimelineTrack;
	isSelected: boolean;
	isExpanded: boolean;
	baseTrackHeight: number;
	expandedContent: React.ReactNode;
	onElementClick: (
		event: React.MouseEvent,
		element: TimelineElementType,
	) => void;
	onElementMouseDown: (
		event: React.MouseEvent,
		element: TimelineElementType,
	) => void;
	onResizeStart: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
		track: TimelineTrack;
		side: "left" | "right";
	}) => void;
	isDropTarget?: boolean;
}) {
	const visibleElement = displayElement ?? element;
	const editorForDblClick = useEditor();
	const isReducedOpacity =
		(canElementBeHidden(visibleElement) && visibleElement.hidden) ||
		isDropTarget;
	return (
		<div
			className="absolute top-0 bottom-0"
			style={{
				left: `${ELEMENT_RING_WIDTH_PX}px`,
				right: `${ELEMENT_RING_WIDTH_PX}px`,
			}}
		>
			<div
				className="absolute inset-0 rounded-sm"
				style={
					isSelected
						? {
								boxShadow: `0 0 0 ${ELEMENT_RING_WIDTH_PX}px var(--primary)`,
							}
						: undefined
				}
			>
				<div
					className={cn(
						"absolute inset-0 overflow-hidden rounded-sm",
						isExpanded && "bg-background",
					)}
				>
					{/* Pointer-only clip selection surface. NOT a <button>: the
					 * clip body hosts interactive descendants (LUT/effects chips,
					 * keyframe handles, movement lane) and nested buttons are
					 * invalid HTML that hydrates incorrectly. Keyboard selection
					 * lives on the track button. */}
					{/* biome-ignore lint/a11y/noStaticElementInteractions: pointer-only clip selection surface; keyboard selection lives on the track button */}
					{/* biome-ignore lint/a11y/useKeyWithClickEvents: pointer-only clip selection surface; keyboard selection lives on the track button */}
					<div
						data-testid={
							element.type === "template-clip"
								? "timeline-template-clip"
								: undefined
						}
						className="absolute inset-0 size-full flex flex-col"
						onClick={(event) => onElementClick(event, element)}
						onDoubleClick={() => {
							if (element.type === "template-clip") {
								const sceneId = element.templateId;
								const scenes = editorForDblClick.scenes.getScenes();
								if (scenes.some((s) => s.id === sceneId)) {
									editorForDblClick.scenes.switchToScene({ sceneId });
								}
							}
						}}
						onMouseDown={(event) => onElementMouseDown(event, element)}
					>
						<div
							className={cn(
								"flex shrink-0 items-center overflow-hidden",
								getTimelineElementClassName({
									type: getTrackTypeForElementType({
										elementType: element.type,
									}),
								}),
								isReducedOpacity && "opacity-50",
							)}
							style={{ height: `${baseTrackHeight}px` }}
						>
							<div className="flex flex-1 min-h-0 h-full items-center overflow-hidden">
								<ElementContent element={visibleElement} track={track} />
							</div>
						</div>
						{expandedContent}
					</div>
				</div>
			</div>

			{isSelected && (
				<>
					<ResizeHandle
						side="left"
						element={element}
						track={track}
						onResizeStart={onResizeStart}
					/>
					<ResizeHandle
						side="right"
						element={element}
						track={track}
						onResizeStart={onResizeStart}
					/>
				</>
			)}
		</div>
	);
}

function ResizeHandle({
	side,
	element,
	track,
	onResizeStart,
}: {
	side: "left" | "right";
	element: TimelineElementType;
	track: TimelineTrack;
	onResizeStart: (params: {
		event: React.MouseEvent;
		element: TimelineElementType;
		track: TimelineTrack;
		side: "left" | "right";
	}) => void;
}) {
	const t = useT("editor.panels");
	const isLeft = side === "left";
	return (
		<button
			type="button"
			className={cn(
				"absolute top-0 bottom-0 w-2",
				isLeft ? "-left-1 cursor-w-resize" : "-right-1 cursor-e-resize",
			)}
			onMouseDown={(event) => onResizeStart({ event, element, track, side })}
			onClick={(event) => event.stopPropagation()}
			aria-label={
				isLeft
					? t("timeline.element.resize_left")
					: t("timeline.element.resize_right")
			}
		></button>
	);
}

function KeyframeIndicators({
	indicators,
	dragState,
	displayedStartTime,
	elementLeft,
	onKeyframeMouseDown,
	onKeyframeClick,
	getVisualOffsetPx,
}: {
	indicators: KeyframeIndicator[];
	dragState: KeyframeDragState;
	displayedStartTime: MediaTime;
	elementLeft: number;
	onKeyframeMouseDown: (params: {
		event: React.MouseEvent;
		keyframes: SelectedKeyframeRef[];
	}) => void;
	onKeyframeClick: (params: {
		event: React.MouseEvent;
		keyframes: SelectedKeyframeRef[];
		orderedKeyframes: SelectedKeyframeRef[];
		indicatorTime: MediaTime;
	}) => void;
	getVisualOffsetPx: (params: {
		indicatorTime: MediaTime;
		indicatorOffsetPx: number;
		isBeingDragged: boolean;
		displayedStartTime: MediaTime;
		elementLeft: number;
	}) => number;
}) {
	const t = useT("editor.panels");
	const { isKeyframeSelected } = useKeyframeSelection();
	const orderedKeyframes = indicators.flatMap(
		(indicator) => indicator.keyframes,
	);

	return indicators.map((indicator) => {
		const isIndicatorSelected = indicator.keyframes.some((keyframe) =>
			isKeyframeSelected({ keyframe }),
		);
		const isBeingDragged = indicator.keyframes.some((keyframe) =>
			dragState.draggingKeyframeIds.has(keyframe.keyframeId),
		);
		const visualOffsetPx = getVisualOffsetPx({
			indicatorTime: indicator.time,
			indicatorOffsetPx: indicator.offsetPx,
			isBeingDragged,
			displayedStartTime,
			elementLeft,
		});

		return (
			<button
				key={indicator.time}
				type="button"
				className="pointer-events-auto absolute top-1/2 -translate-x-1/2 -translate-y-1/2 cursor-grab mr-0.5"
				style={{ left: visualOffsetPx }}
				onMouseDown={(event) =>
					onKeyframeMouseDown({ event, keyframes: indicator.keyframes })
				}
				onClick={(event) =>
					onKeyframeClick({
						event,
						keyframes: indicator.keyframes,
						orderedKeyframes,
						indicatorTime: indicator.time,
					})
				}
				aria-label={t("timeline.select_keyframe")}
				title={t("timeline.select_keyframe")}
			>
				<HugeiconsIcon
					icon={KeyframeIcon}
					className={cn(
						"size-3.5 text-black",
						isIndicatorSelected ? "fill-primary" : "fill-white",
					)}
					strokeWidth={1.5}
				/>
			</button>
		);
	});
}

function ExpandedKeyframeLanes({
	rows,
	keyframes,
	trackId,
	elementId,
	displayedStartTime,
	zoomLevel,
	elementLeft,
	keyframeDragState,
	onKeyframeMouseDown,
	onKeyframeClick,
	getVisualOffsetPx,
	containerRef,
	onLaneMouseDown,
	onLaneClick,
	selectionBox,
	isBoxSelecting,
}: {
	rows: ExpandedRow[];
	keyframes: ElementKeyframe[];
	trackId: string;
	elementId: string;
	displayedStartTime: MediaTime;
	zoomLevel: number;
	elementLeft: number;
	keyframeDragState: KeyframeDragState;
	onKeyframeMouseDown: (params: {
		event: React.MouseEvent;
		keyframes: SelectedKeyframeRef[];
	}) => void;
	containerRef: React.RefObject<HTMLDivElement | null>;
	onLaneMouseDown: (event: React.MouseEvent) => void;
	onLaneClick: (event: React.MouseEvent) => void;
	selectionBox: {
		startPos: { x: number; y: number };
		currentPos: { x: number; y: number };
		isActive: boolean;
	} | null;
	isBoxSelecting: boolean;
	onKeyframeClick: (params: {
		event: React.MouseEvent;
		keyframes: SelectedKeyframeRef[];
		orderedKeyframes: SelectedKeyframeRef[];
		indicatorTime: MediaTime;
	}) => void;
	getVisualOffsetPx: (params: {
		indicatorTime: MediaTime;
		indicatorOffsetPx: number;
		isBeingDragged: boolean;
		displayedStartTime: MediaTime;
		elementLeft: number;
	}) => number;
}) {
	const t = useT("editor.panels");
	const { isKeyframeSelected } = useKeyframeSelection();

	const orderedKeyframes = useMemo(
		() =>
			[...keyframes]
				.sort(
					(a, b) =>
						a.time - b.time || a.propertyPath.localeCompare(b.propertyPath),
				)
				.map((kf) => ({
					trackId,
					elementId,
					propertyPath: kf.propertyPath,
					keyframeId: kf.id,
				})),
		[keyframes, trackId, elementId],
	);

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: expanded keyframe lanes are a pointer-only editing surface
		// biome-ignore lint/a11y/useKeyWithClickEvents: expanded keyframe lanes are a pointer-only editing surface
		<div
			ref={containerRef}
			className="relative flex flex-col"
			onMouseDown={onLaneMouseDown}
			onClick={onLaneClick}
		>
			{rows.map((row) => {
				const laneKeyframes = keyframes.filter(
					(kf) => kf.propertyPath === row.propertyPath,
				);
				return (
					<div
						key={row.propertyPath}
						className={cn("relative flex items-center bg-muted/50")}
						style={{ height: `${KEYFRAME_LANE_HEIGHT_PX}px` }}
					>
						{laneKeyframes.map((kf) => {
							const keyframeRef: SelectedKeyframeRef = {
								trackId,
								elementId,
								propertyPath: row.propertyPath,
								keyframeId: kf.id,
							};
							const isBeingDragged = keyframeDragState.draggingKeyframeIds.has(
								kf.id,
							);
							const kfLeft = timelineTimeToSnappedPixels({
								time: displayedStartTime + kf.time,
								zoomLevel,
							});
							const offsetPx = kfLeft - elementLeft;
							const visualOffset = getVisualOffsetPx({
								indicatorTime: kf.time,
								indicatorOffsetPx: offsetPx,
								isBeingDragged,
								displayedStartTime,
								elementLeft,
							});
							const isSelected = isKeyframeSelected({
								keyframe: keyframeRef,
							});

							return (
								<button
									key={kf.id}
									type="button"
									className={cn(
										"pointer-events-auto absolute top-1/2 -translate-x-1/2 -translate-y-1/2 cursor-grab",
										isBoxSelecting && "pointer-events-none",
									)}
									style={{ left: visualOffset }}
									onMouseDown={(event) => {
										event.stopPropagation();
										onKeyframeMouseDown({
											event,
											keyframes: [keyframeRef],
										});
									}}
									onClick={(event) => {
										event.stopPropagation();
										onKeyframeClick({
											event,
											keyframes: [keyframeRef],
											orderedKeyframes,
											indicatorTime: kf.time,
										});
									}}
									aria-label={t("timeline.select_keyframe")}
									title={t("timeline.select_keyframe")}
								>
									<HugeiconsIcon
										icon={KeyframeIcon}
										className={cn(
											"size-3.5 text-black mr-1",
											isSelected ? "fill-primary" : "fill-white",
										)}
										strokeWidth={1.5}
									/>
								</button>
							);
						})}
					</div>
				);
			})}
			{selectionBox && (
				<SelectionBox
					startPos={selectionBox.startPos}
					currentPos={selectionBox.currentPos}
					containerRef={containerRef}
					isActive={selectionBox.isActive}
				/>
			)}
		</div>
	);
}

interface ElementContentProps {
	element: TimelineElementType;
	track: TimelineTrack;
}

function TextElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "text" }>;
}) {
	return (
		<div className="flex size-full items-center justify-start pl-2">
			<span className="truncate text-xs text-white">
				{element.params.content as string}
			</span>
		</div>
	);
}

function EffectElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "effect" }>;
}) {
	const isLut = element.effectType === "effect-lut";
	return (
		<div className="flex size-full items-center justify-start gap-1 pl-2">
			<HugeiconsIcon
				icon={isLut ? ColorsIcon : MagicWand05Icon}
				className="size-4 shrink-0 text-white"
			/>
			<span className="truncate text-xs text-white">{element.name}</span>
		</div>
	);
}

function StickerElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "sticker" }>;
}) {
	return (
		<div className="flex size-full items-center gap-2 pl-2">
			<Image
				src={resolveStickerId({
					stickerId: element.stickerId,
					options: { width: 20, height: 20 },
				})}
				alt={element.name}
				className="size-4 shrink-0"
				width={20}
				height={20}
				unoptimized
			/>
			<span className="truncate text-xs text-white">{element.name}</span>
		</div>
	);
}

function GaugeElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "gauge" }>;
}) {
	const definition = getGaugeDefinition({ gaugeId: element.gaugeId });
	const t = useT("editor.panels");
	// Gauge element names carry the catalog labelKey ("gauge.widget.*");
	// translate at render so the timeline follows the UI locale. Names
	// created before this convention (or user-renamed) render as-is.
	const labelKey = definition?.labelKey;
	const displayName =
		labelKey && element.name.startsWith("gauge.")
			? t(labelKey as never)
			: element.name;
	return (
		<div className="flex size-full items-center gap-2 pl-2">
			{definition ? (
				<Image
					src={definition.thumb}
					alt={displayName}
					className="size-4 shrink-0"
					width={20}
					height={20}
					unoptimized
				/>
			) : null}
			<span className="truncate text-xs text-white">{displayName}</span>
		</div>
	);
}

function GraphicElementContent({
	element,
}: {
	element: Extract<TimelineElementType, { type: "graphic" }>;
}) {
	return (
		<div className="flex size-full items-center gap-2 pl-2">
			<Image
				src={buildGraphicPreviewUrl({
					definitionId: element.definitionId,
					params: element.params,
					size: 20,
				})}
				alt={element.name}
				className="size-4 shrink-0"
				width={20}
				height={20}
				unoptimized
			/>
			<span className="truncate text-xs text-white">{element.name}</span>
		</div>
	);
}

function AudioElementContent({
	element,
	trackId,
}: {
	element: AudioElement;
	trackId: string;
}) {
	const pixelsPerSecond = useContext(PixelsPerSecondContext);
	if (pixelsPerSecond === null) {
		throw new Error(
			"AudioElementContent must be rendered inside PixelsPerSecondContext.Provider",
		);
	}
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const mediaAsset =
		element.sourceType === "upload"
			? (mediaAssets.find((asset) => asset.id === element.mediaId) ?? null)
			: null;

	const audioBuffer =
		element.sourceType === "library" ? element.buffer : undefined;
	const audioUrl =
		element.sourceType === "library" ? element.sourceUrl : undefined;
	const source =
		element.sourceType === "upload" ? mediaAsset?.source : undefined;
	const sourceKey =
		element.sourceType === "upload"
			? buildWaveformSourceKey({ kind: "media", id: element.mediaId })
			: buildWaveformSourceKey({ kind: "library", id: element.sourceUrl });
	const mediaLabel = mediaAsset?.name ?? element.name;
	const gainSamples = useMemo(
		() =>
			buildWaveformGainSamples({
				element,
				count: WAVEFORM_GAIN_SAMPLE_COUNT,
			}),
		[element],
	);
	if (audioBuffer || audioUrl || source) {
		return (
			<div className="group/audio relative size-full">
				<MediaElementHeader name={mediaLabel} hasFade={false} />
				<div className="absolute inset-x-0 top-5 bottom-0 overflow-hidden">
					<AudioWaveform
						sourceKey={sourceKey}
						source={source}
						audioBuffer={audioBuffer}
						audioUrl={audioUrl}
						gainSamples={gainSamples}
						pixelsPerSecond={pixelsPerSecond}
						clipDurationSec={element.duration / TICKS_PER_SECOND}
						retime={element.retime}
						sourceStartSec={element.trimStart / TICKS_PER_SECOND}
						color={TIMELINE_TRACK_THEME.audio.waveformColor}
					/>
					<AudioVolumeLine element={element} trackId={trackId} />
				</div>
			</div>
		);
	}

	return (
		<div className="group/audio relative size-full">
			<div className="flex size-full items-center pl-2">
				<span className="text-foreground/80 truncate text-xs">
					{element.name}
				</span>
			</div>
			<AudioVolumeLine element={element} trackId={trackId} />
		</div>
	);
}

function EffectsButton({
	element,
	track,
}: {
	element: VideoElement | ImageElement;
	track: TimelineTrack;
}) {
	const editor = useEditor();
	const setActiveTab = usePropertiesStore((s) => s.setActiveTab);
	const t = useT("editor.panels");

	const handleClick = (event: React.MouseEvent) => {
		event.stopPropagation();
		editor.selection.setSelectedElements({
			elements: [{ trackId: track.id, elementId: element.id }],
		});
		setActiveTab(element.type, "effects");
	};

	return (
		<button
			type="button"
			aria-label={t("timeline.open_effects")}
			title={t("timeline.open_effects")}
			className="flex shrink-0 justify-center text-white cursor-pointer"
			onMouseDown={(event) => event.stopPropagation()}
			onClick={handleClick}
		>
			<HugeiconsIcon icon={MagicWand05Icon} size={12} />
		</button>
	);
}

function LutButton({
	element,
	track,
}: {
	element: VideoElement | ImageElement;
	track: TimelineTrack;
}) {
	const editor = useEditor();
	const setActiveTab = usePropertiesStore((s) => s.setActiveTab);
	const t = useT("editor.panels");

	const handleClick = (event: React.MouseEvent) => {
		event.stopPropagation();
		editor.selection.setSelectedElements({
			elements: [{ trackId: track.id, elementId: element.id }],
		});
		setActiveTab(element.type, "lut");
	};

	return (
		<button
			type="button"
			aria-label={t("timeline.open_lut")}
			title={t("timeline.open_lut")}
			className="flex shrink-0 justify-center text-white cursor-pointer"
			onMouseDown={(event) => event.stopPropagation()}
			onClick={handleClick}
		>
			<HugeiconsIcon icon={ColorsIcon} size={12} />
		</button>
	);
}

function TiledMediaContent({
	element,
	track,
}: {
	element: VideoElement | ImageElement;
	track: TimelineTrack;
}) {
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const mediaAsset =
		mediaAssets.find((asset) => asset.id === element.mediaId) ?? null;

	const hasLuts =
		element.effects?.some((e) => e.type === "effect-lut") ?? false;
	const hasNonLutEffects =
		element.effects?.some((e) => e.type !== "effect-lut") ?? false;
	const hasAnyModifiers = hasLuts || hasNonLutEffects;

	const modifiersLeading = hasAnyModifiers ? (
		<div className="flex items-center gap-1.5">
			{hasNonLutEffects && <EffectsButton element={element} track={track} />}
			{hasLuts && <LutButton element={element} track={track} />}
		</div>
	) : null;

	return (
		<>
			<TiledMediaThumbnails
				element={element}
				track={track}
				mediaAsset={mediaAsset}
			/>
			<MediaElementHeader
				name={mediaAsset?.name}
				leading={modifiersLeading}
				hasFade={true}
			/>
		</>
	);
}

/**
 * Filmstrip layer for a video/image element.
 *
 * - Video with a planned `ThumbnailStrip`: renders `<TimelineFilmstrip>`,
 *   a canvas layer whose cell footprint is **fixed on screen** (a
 *   `trackHeight × frameAspectRatio` slot). Zoom changes how many cells
 *   fit on the clip; the cells themselves never stretch. Sample density
 *   on the atlas is a source-time property, decoupled from timeline zoom.
 * - Unsampled video cells show the muted background, with the available
 *   asset cover under the first cell at the source start.
 * - Image: keeps the legacy single-frame repeat unchanged.
 */
function TiledMediaThumbnails({
	element,
	track,
	mediaAsset,
}: {
	element: VideoElement | ImageElement;
	track: TimelineTrack;
	mediaAsset: MediaAsset | null;
}) {
	const visibilityRef = useRef<HTMLDivElement>(null);
	const trackHeight = getTrackHeight({ type: track.type });
	const pxPerSec = useContext(PixelsPerSecondContext);
	const stripAsset = element.type === "video" ? mediaAsset : null;
	const visible = useThumbnailVisibility(visibilityRef);
	const strip = useThumbnailStrip({ asset: stripAsset, visible });
	const stitchedCover = stitchedFilmstripCover(stripAsset);
	const fallbackUrl =
		element.type === "image" ? getAssetThumbnailUrl(mediaAsset) : undefined;

	const filmstrip =
		element.type === "video" && pxPerSec !== null ? (
			<TimelineFilmstrip
				strip={strip}
				stitchedCover={stitchedCover}
				coverUrl={
					mediaAsset?.panoramic?.needsStitching
						? undefined
						: getAssetThumbnailUrl(mediaAsset)
				}
				pixelsPerSecond={pxPerSec}
				clipDurationSec={element.duration / TICKS_PER_SECOND}
				sourceStartSec={element.trimStart / TICKS_PER_SECOND}
				retime={element.retime}
				cellWidthPx={
					trackHeight *
					(strip?.plan.frameAspectRatio ??
						(stitchedCover ? 2 : FALLBACK_TILE_ASPECT_RATIO))
				}
			/>
		) : null;

	if (!fallbackUrl) {
		return (
			<div
				ref={visibilityRef}
				className={cn(
					"absolute inset-0 pointer-events-none",
					element.type === "video" && "bg-muted",
				)}
			>
				{element.type === "image" && (
					<span className="text-foreground/80 truncate text-xs">
						{element.name}
					</span>
				)}
				{filmstrip}
			</div>
		);
	}

	const tileWidth = trackHeight * FALLBACK_TILE_ASPECT_RATIO;
	return (
		<div
			ref={visibilityRef}
			className="absolute inset-0"
			style={{
				backgroundColor: "var(--muted)",
				backgroundImage: `url(${fallbackUrl})`,
				backgroundRepeat: "repeat-x",
				backgroundSize: `${tileWidth}px ${trackHeight}px`,
				backgroundPosition: "left center",
				pointerEvents: "none",
			}}
		>
			{filmstrip}
		</div>
	);
}

function MediaElementHeader({
	name,
	leading,
	hasFade,
}: {
	name?: string | null;
	leading?: ReactNode;
	hasFade?: boolean;
}) {
	if (!name && !leading) {
		return null;
	}

	return (
		<div
			className={cn(
				"absolute top-0 left-0 flex h-5 w-full bg-linear-to-b pt-1",
				hasFade && "from-black/30 to-transparent",
			)}
		>
			{leading && <div className="pl-1">{leading}</div>}
			{name && (
				<span className="truncate px-1.5 text-[0.6rem] leading-tight text-white/75">
					{name}
				</span>
			)}
		</div>
	);
}

function ElementContent({ element, track }: ElementContentProps) {
	switch (element.type) {
		case "text":
			return <TextElementContent element={element} />;
		case "effect":
			return <EffectElementContent element={element} />;
		case "sticker":
			return <StickerElementContent element={element} />;
		case "gauge":
			return <GaugeElementContent element={element} />;
		case "graphic":
			return <GraphicElementContent element={element} />;
		case "audio":
			return <AudioElementContent element={element} trackId={track.id} />;
		case "video":
		case "image":
			return <TiledMediaContent element={element} track={track} />;
		case "template-clip":
			return <TemplateClipElementContent element={element} />;
	}
}

function TemplateClipElementContent({
	element,
}: {
	element: TemplateClipElement;
}) {
	const t = useT("editor.panels");
	const visibilityRef = useRef<HTMLDivElement>(null);
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const scenes = useEditor((e) => e.scenes.getScenes());
	const isLinkedScene = scenes.some((s) => s.id === element.templateId);
	const selectedVideo = pickTemplateClipVideo({
		scene: element.templateScene,
		mediaAssets,
		mediaOverrides: element.mediaOverrides,
	});
	const video = selectedVideo?.element;
	const visible = useThumbnailVisibility(visibilityRef);
	const strip = useThumbnailStrip({
		asset: selectedVideo?.asset ?? null,
		visible,
	});
	const pixelsPerSecond = useContext(PixelsPerSecondContext);
	const stitchedCover =
		element.trimStart === 0
			? stitchedFilmstripCover(selectedVideo?.asset)
			: undefined;

	const imageUrl = useMemo(() => {
		if (selectedVideo) return null;

		const scene = element.templateScene;
		if (!scene) return null;
		const allTracks = [scene.tracks.main, ...scene.tracks.overlay];
		for (const track of allTracks) {
			for (const el of track.elements) {
				if (el.type === "image") {
					const asset = mediaAssets.find((a) => a.id === el.mediaId);
					if (asset) return getAssetThumbnailUrl(asset) ?? null;
				}
			}
		}
		return null;
	}, [element.templateScene, mediaAssets, selectedVideo]);

	if (imageUrl || selectedVideo) {
		const trackHeight = 48;
		const tileWidth = trackHeight * FALLBACK_TILE_ASPECT_RATIO;
		return (
			<div ref={visibilityRef} className="absolute inset-0 bg-muted">
				{pixelsPerSecond !== null && video?.type === "video" && (
					<TimelineFilmstrip
						strip={strip}
						stitchedCover={stitchedCover}
						coverUrl={
							element.trimStart === 0 &&
							!selectedVideo?.asset.panoramic?.needsStitching
								? getAssetThumbnailUrl(selectedVideo?.asset)
								: undefined
						}
						pixelsPerSecond={pixelsPerSecond}
						clipDurationSec={element.duration / TICKS_PER_SECOND}
						sourceStartSec={video.trimStart / TICKS_PER_SECOND}
						retime={video.retime}
						cellWidthPx={
							trackHeight *
							(strip?.plan.frameAspectRatio ??
								(stitchedCover ? 2 : FALLBACK_TILE_ASPECT_RATIO))
						}
						className="absolute inset-0"
					/>
				)}
				{imageUrl && (
					<div
						className="absolute inset-0"
						style={{
							backgroundImage: `url(${imageUrl})`,
							backgroundRepeat: "repeat-x",
							backgroundSize: `${tileWidth}px ${trackHeight}px`,
							backgroundPosition: "left center",
							pointerEvents: "none",
						}}
					/>
				)}
				{isLinkedScene && (
					<div className="absolute inset-x-0 bottom-0 h-[3px] bg-amber-400" />
				)}
				<div className="absolute top-0 left-0 flex h-5 w-full bg-linear-to-b from-black/30 to-transparent pt-1">
					{isLinkedScene ? (
						<div className="ml-1 flex items-center gap-0.5 rounded-sm bg-amber-400/80 px-1">
							<HugeiconsIcon
								icon={PackageIcon}
								className="size-2.5 shrink-0 text-amber-900"
							/>
							<span className="text-[0.5rem] font-semibold leading-tight text-amber-900">
								{t("timeline.element.scene_badge")}
							</span>
						</div>
					) : (
						<HugeiconsIcon
							icon={PackageIcon}
							className="ml-1 size-3 shrink-0 text-white/75"
						/>
					)}
					<span className="truncate px-1 text-[0.6rem] leading-tight text-white/75">
						{element.templateMeta.name || element.name}
					</span>
				</div>
			</div>
		);
	}

	if (isLinkedScene) {
		return (
			<div
				ref={visibilityRef}
				className="flex size-full items-center gap-1.5 bg-amber-400 pl-2"
			>
				<div className="flex items-center gap-0.5 rounded-sm bg-amber-500/60 px-1 py-0.5">
					<HugeiconsIcon
						icon={PackageIcon}
						className="size-2.5 shrink-0 text-amber-900"
					/>
					<span className="text-[0.5rem] font-semibold leading-tight text-amber-900">
						{t("timeline.element.scene_badge")}
					</span>
				</div>
				<span className="truncate text-xs font-medium text-amber-900">
					{element.templateMeta.name || element.name}
				</span>
			</div>
		);
	}

	return (
		<div
			ref={visibilityRef}
			className="flex size-full items-center gap-1.5 bg-amber-400 pl-2"
		>
			<HugeiconsIcon
				icon={PackageIcon}
				className="size-3.5 shrink-0 text-amber-900"
			/>
			<span className="truncate text-xs font-medium text-amber-900">
				{element.templateMeta.name || element.name}
			</span>
		</div>
	);
}

function CopyMenuItem() {
	const t = useT("editor.panels");
	return (
		<ActionMenuItem
			action="copy-selected"
			icon={<HugeiconsIcon icon={Copy01Icon} />}
		>
			{t("timeline.element_menu.copy")}
		</ActionMenuItem>
	);
}

function MuteMenuItem({
	isMultipleSelected,
	isCurrentElementSelected,
	isMuted,
}: {
	isMultipleSelected: boolean;
	isCurrentElementSelected: boolean;
	isMuted: boolean;
}) {
	const t = useT("editor.panels");
	const getIcon = () => {
		if (isMultipleSelected && isCurrentElementSelected) {
			return <HugeiconsIcon icon={VolumeMute02Icon} />;
		}
		return isMuted ? (
			<HugeiconsIcon icon={VolumeOffIcon} />
		) : (
			<HugeiconsIcon icon={VolumeHighIcon} />
		);
	};

	return (
		<ActionMenuItem action="toggle-elements-muted-selected" icon={getIcon()}>
			{isMuted
				? t("timeline.element_menu.unmute")
				: t("timeline.element_menu.mute")}
		</ActionMenuItem>
	);
}

function VisibilityMenuItem({
	element,
	isMultipleSelected,
	isCurrentElementSelected,
}: {
	element: TimelineElementType;
	isMultipleSelected: boolean;
	isCurrentElementSelected: boolean;
}) {
	const t = useT("editor.panels");
	const isHidden = canElementBeHidden(element) && element.hidden;

	const getIcon = () => {
		if (isMultipleSelected && isCurrentElementSelected) {
			return <HugeiconsIcon icon={ViewOffSlashIcon} />;
		}
		return isHidden ? (
			<HugeiconsIcon icon={ViewIcon} />
		) : (
			<HugeiconsIcon icon={ViewOffSlashIcon} />
		);
	};

	return (
		<ActionMenuItem
			action="toggle-elements-visibility-selected"
			icon={getIcon()}
		>
			{isHidden
				? t("timeline.element_menu.show")
				: t("timeline.element_menu.hide")}
		</ActionMenuItem>
	);
}

function DeleteMenuItem({
	isMultipleSelected,
	isCurrentElementSelected,
	elementType,
	selectedCount,
}: {
	isMultipleSelected: boolean;
	isCurrentElementSelected: boolean;
	elementType: TimelineElementType["type"];
	selectedCount: number;
}) {
	const t = useT("editor.panels");
	return (
		<ActionMenuItem
			action="delete-selected"
			variant="destructive"
			icon={<HugeiconsIcon icon={Delete02Icon} />}
		>
			{isMultipleSelected && isCurrentElementSelected
				? t("timeline.element_menu.delete_many", { count: selectedCount })
				: elementType === "text"
					? t("timeline.element_menu.delete_text")
					: t("timeline.element_menu.delete_clip")}
		</ActionMenuItem>
	);
}

function ActionMenuItem({
	action,
	children,
	...props
}: Omit<ComponentProps<typeof ContextMenuItem>, "onClick" | "textRight"> & {
	action: TActionWithOptionalArgs;
	children: ReactNode;
}) {
	return (
		<ContextMenuItem
			onClick={(event: React.MouseEvent) => {
				event.stopPropagation();
				invokeAction(action);
			}}
			textRight={getDisplayShortcut({ action })}
			{...props}
		>
			{children}
		</ContextMenuItem>
	);
}
