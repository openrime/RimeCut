import { useEditor } from "@/hooks/use-editor";
import { useElementSelection } from "@/hooks/timeline/element/use-element-selection";
import {
	TooltipProvider,
	Tooltip,
	TooltipTrigger,
	TooltipContent,
} from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { TIMELINE_ZOOM_BUTTON_FACTOR } from "./interaction";
import { TIMELINE_ZOOM_MAX } from "@/lib/timeline/scale";
import { sliderToZoom, zoomToSlider } from "@/lib/timeline/zoom-utils";
import { ScenesView } from "@/components/editor/scenes-view";
import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { getMainScene } from "@/lib/scenes";
import { type TActionWithOptionalArgs, invokeAction } from "@/lib/actions";
import { useKeyboardShortcutsHelp } from "@/hooks/use-keyboard-shortcuts-help";
import {
	canToggleSourceAudio,
	isSourceAudioSeparated,
} from "@/lib/timeline/audio-separation";
import { hasMediaId } from "@/lib/timeline";
import { cn } from "@/utils/ui";
import { useTimelineStore } from "@/stores/timeline-store";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
	Bookmark02Icon,
	Delete02Icon,
	SnowIcon,
	ScissorIcon,
	MagnetIcon,
	SearchAddIcon,
	SearchMinusIcon,
	Copy01Icon,
	AlignLeftIcon,
	AlignRightIcon,
	Link02Icon,
	Layers01Icon,
	Chart03Icon,
	Unlink02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Globe } from "lucide-react";
import { OcRippleIcon } from "@/components/icons";
import { usePanoramaSphere } from "@/components/editor/panels/preview/panorama-sphere-context";
import { GraphEditorPopover } from "./graph-editor/popover";
import { PopoverTrigger } from "@/components/ui/popover";
import { useGraphEditorController } from "./graph-editor/use-controller";
import { useT } from "@/lib/i18n";

export function TimelineToolbar({
	zoomLevel,
	minZoom,
	setZoomLevel,
}: {
	zoomLevel: number;
	minZoom: number;
	setZoomLevel: ({ zoom }: { zoom: number }) => void;
}) {
	const handleZoom = ({ direction }: { direction: "in" | "out" }) => {
		const newZoomLevel =
			direction === "in"
				? Math.min(TIMELINE_ZOOM_MAX, zoomLevel * TIMELINE_ZOOM_BUTTON_FACTOR)
				: Math.max(minZoom, zoomLevel / TIMELINE_ZOOM_BUTTON_FACTOR);
		setZoomLevel({ zoom: newZoomLevel });
	};

	return (
		<ScrollArea className="scrollbar-hidden">
			<div className="flex flex-wrap items-center justify-between border-b px-2 py-1 gap-y-1 lg:h-10 lg:flex-nowrap">
				<ToolbarLeftSection />

				<div className="order-3 flex w-full items-center justify-between gap-1 lg:order-none lg:w-auto">
					<SceneSelector />

					<TimelineToolbarRightSection
						zoomLevel={zoomLevel}
						minZoom={minZoom}
						onZoomChange={(zoom) => setZoomLevel({ zoom })}
						onZoom={handleZoom}
					/>
				</div>
			</div>
		</ScrollArea>
	);
}

function ToolbarLeftSection() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const mediaAssets = useEditor((currentEditor) =>
		currentEditor.media.getAssets(),
	);
	const { selectedElements } = useElementSelection();
	const currentTime = useEditor((e) => e.playback.getCurrentTime());
	const freezeFrameInProgress = useEditor((e) =>
		e.timeline.isFreezeFrameInProgress(),
	);
	const graphEditor = useGraphEditorController();
	const isCurrentlyBookmarked = useEditor((e) =>
		e.scenes.isBookmarked({ time: e.playback.getCurrentTime() }),
	);
	const selectedElement =
		selectedElements.length === 1
			? (editor.timeline.getElementsWithTracks({
					elements: selectedElements,
				})[0] ?? null)
			: null;
	const selectedMediaAsset = (() => {
		if (!selectedElement) {
			return null;
		}

		const { element } = selectedElement;
		if (!hasMediaId(element)) {
			return null;
		}

		return mediaAssets.find((asset) => asset.id === element.mediaId) ?? null;
	})();
	const canToggleSelectedSourceAudio =
		!!selectedElement &&
		canToggleSourceAudio(selectedElement.element, selectedMediaAsset);
	const isSelectedSourceAudioSeparated =
		selectedElement?.element.type === "video" &&
		isSourceAudioSeparated({
			element: selectedElement.element,
		});
	const sourceAudioLabel = isSelectedSourceAudioSeparated
		? t("timeline.recover_audio")
		: t("timeline.extract_audio");
	const hasFreezeFrameTarget =
		selectedElement?.element.type === "video" &&
		selectedMediaAsset?.type === "video" &&
		!!selectedMediaAsset.source;
	const isFreezeFrameInRange =
		!!selectedElement &&
		currentTime >= selectedElement.element.startTime &&
		currentTime <=
			selectedElement.element.startTime + selectedElement.element.duration;
	const freezeFrameTooltip = freezeFrameInProgress
		? t("timeline.freeze_frame_busy")
		: !hasFreezeFrameTarget
			? t("timeline.freeze_frame_select_video")
			: !isFreezeFrameInRange
				? t("timeline.freeze_frame_outside")
				: t("timeline.freeze_frame");

	const handleAction = ({
		action,
		event,
	}: {
		action: TActionWithOptionalArgs;
		event: React.MouseEvent;
	}) => {
		event.stopPropagation();
		invokeAction(action);
	};

	return (
		<div className="flex items-center gap-1">
			<TooltipProvider delayDuration={500}>
				<ToolbarButton
					action="split"
					icon={<HugeiconsIcon icon={ScissorIcon} />}
					tooltip={t("timeline.split_element")}
					onClick={({ event }) => handleAction({ action: "split", event })}
				/>

				<ToolbarButton
					action="split-left"
					icon={<HugeiconsIcon icon={AlignLeftIcon} />}
					tooltip={t("timeline.split_left")}
					onClick={({ event }) => handleAction({ action: "split-left", event })}
				/>

				<ToolbarButton
					action="split-right"
					icon={<HugeiconsIcon icon={AlignRightIcon} />}
					tooltip={t("timeline.split_right")}
					onClick={({ event }) =>
						handleAction({ action: "split-right", event })
					}
				/>

				<ToolbarButton
					action="toggle-source-audio"
					icon={
						<HugeiconsIcon
							icon={isSelectedSourceAudioSeparated ? Unlink02Icon : Link02Icon}
						/>
					}
					tooltip={sourceAudioLabel}
					disabled={!canToggleSelectedSourceAudio}
					onClick={({ event }) =>
						handleAction({ action: "toggle-source-audio", event })
					}
				/>

				<ToolbarButton
					action="duplicate-selected"
					icon={<HugeiconsIcon icon={Copy01Icon} />}
					tooltip={t("timeline.duplicate_element")}
					onClick={({ event }) =>
						handleAction({ action: "duplicate-selected", event })
					}
				/>

				<ToolbarButton
					action="freeze-frame"
					icon={<HugeiconsIcon icon={SnowIcon} />}
					tooltip={freezeFrameTooltip}
					disabled={
						freezeFrameInProgress ||
						!hasFreezeFrameTarget ||
						!isFreezeFrameInRange
					}
					onClick={({ event }) =>
						handleAction({ action: "freeze-frame", event })
					}
				/>

				<ToolbarButton
					action="delete-selected"
					icon={<HugeiconsIcon icon={Delete02Icon} />}
					tooltip={t("timeline.delete_element")}
					onClick={({ event }) =>
						handleAction({ action: "delete-selected", event })
					}
				/>

				<div className="bg-border mx-1 h-6 w-px" />

				<ToolbarButton
					action="toggle-bookmark"
					icon={<HugeiconsIcon icon={Bookmark02Icon} />}
					isActive={isCurrentlyBookmarked}
					tooltip={
						isCurrentlyBookmarked
							? t("timeline.remove_bookmark")
							: t("timeline.add_bookmark")
					}
					onClick={({ event }) =>
						handleAction({ action: "toggle-bookmark", event })
					}
				/>

				<GraphEditorPopover
					open={graphEditor.open}
					onOpenChange={graphEditor.onOpenChange}
					value={
						graphEditor.state.status === "ready"
							? graphEditor.state.cubicBezier
							: null
					}
					unavailableReason={
						graphEditor.state.status === "unavailable"
							? graphEditor.state.reason
							: undefined
					}
					message={graphEditor.state.message}
					componentOptions={graphEditor.state.componentOptions}
					activeComponentKey={graphEditor.state.activeComponentKey}
					onActiveComponentKeyChange={graphEditor.onActiveComponentKeyChange}
					onPreviewValue={graphEditor.onPreviewValue}
					onCommitValue={graphEditor.onCommitValue}
					onCancelPreview={graphEditor.onCancelPreview}
				>
					<ToolbarButton
						icon={<HugeiconsIcon icon={Chart03Icon} />}
						tooltip={
							graphEditor.state.status === "ready"
								? t("timeline.open_graph_editor")
								: t(
										`timeline.graph_unavailable.${graphEditor.state.reason}` as never,
									)
						}
						disabled={!graphEditor.canOpen}
						buttonWrapper={(button) =>
							graphEditor.canOpen ? (
								<PopoverTrigger asChild>{button}</PopoverTrigger>
							) : (
								button
							)
						}
					/>
				</GraphEditorPopover>
			</TooltipProvider>
		</div>
	);
}

function SceneSelector() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const currentScene = editor.scenes.getActiveScene();
	const scenes = editor.scenes.getScenes();
	const mainScene = getMainScene({ scenes });
	const isOnMainScene = currentScene?.id === mainScene?.id;

	return (
		<div
			className="flex items-center gap-1"
			data-testid="scene-selector"
			data-current-scene-id={currentScene?.id}
		>
			<Breadcrumb>
				<BreadcrumbList className="flex-nowrap text-xs sm:gap-1.5">
					{!isOnMainScene && mainScene && (
						<>
							<BreadcrumbItem>
								<BreadcrumbLink
									data-testid="scene-main-breadcrumb"
									className="cursor-pointer text-xs whitespace-nowrap"
									onClick={() =>
										editor.scenes.switchToScene({
											sceneId: mainScene.id,
										})
									}
								>
									{mainScene.name}
								</BreadcrumbLink>
							</BreadcrumbItem>
							<BreadcrumbSeparator />
						</>
					)}
					<BreadcrumbItem>
						<BreadcrumbPage className="text-xs whitespace-nowrap">
							{currentScene?.name || t("timeline.no_scene")}
						</BreadcrumbPage>
					</BreadcrumbItem>
				</BreadcrumbList>
			</Breadcrumb>
			<TooltipProvider delayDuration={500}>
				<Tooltip delayDuration={200}>
					<ScenesView>
						<TooltipTrigger asChild>
							<Button
								data-testid="scenes-view-trigger"
								variant="ghost"
								size="icon"
								className="size-7 shrink-0"
								aria-label={t("timeline.open_scenes")}
							>
								<HugeiconsIcon icon={Layers01Icon} className="size-4" />
							</Button>
						</TooltipTrigger>
					</ScenesView>
					<TooltipContent>{t("timeline.open_scenes")}</TooltipContent>
				</Tooltip>
			</TooltipProvider>
		</div>
	);
}

export function TimelineToolbarRightSection({
	zoomLevel,
	minZoom,
	onZoomChange,
	onZoom,
}: {
	zoomLevel: number;
	minZoom: number;
	onZoomChange: (zoom: number) => void;
	onZoom: (options: { direction: "in" | "out" }) => void;
}) {
	const t = useT("editor.panels");
	const snappingEnabled = useTimelineStore((s) => s.snappingEnabled);
	const rippleEditingEnabled = useTimelineStore((s) => s.rippleEditingEnabled);
	const toggleSnapping = useTimelineStore((s) => s.toggleSnapping);
	const toggleRippleEditing = useTimelineStore((s) => s.toggleRippleEditing);
	const { sphereAvailable, sphereOpen, toggleSphere } = usePanoramaSphere();

	return (
		<div className="flex items-center gap-1">
			<TooltipProvider delayDuration={500}>
				<ToolbarButton
					action="toggle-snapping"
					icon={<HugeiconsIcon icon={MagnetIcon} />}
					isActive={snappingEnabled}
					tooltip={t("timeline.auto_snapping")}
					onClick={() => toggleSnapping()}
				/>

				<ToolbarButton
					action="toggle-ripple-editing"
					icon={<OcRippleIcon size={24} className="scale-110" />}
					isActive={rippleEditingEnabled}
					tooltip={t("timeline.ripple_editing")}
					onClick={() => toggleRippleEditing()}
				/>
			</TooltipProvider>

			<div className="bg-border mx-1 h-6 w-px" />

			<TooltipProvider delayDuration={500}>
				<div className="flex items-center gap-1">
					<Tooltip delayDuration={200}>
						<TooltipTrigger asChild>
							<Button
								variant="text"
								size="icon"
								onClick={() => onZoom({ direction: "out" })}
								aria-label={t("timeline.zoom_out")}
							>
								<HugeiconsIcon icon={SearchMinusIcon} />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("timeline.zoom_out")}</TooltipContent>
					</Tooltip>
					<Slider
						className="w-28"
						aria-label={t("timeline.zoom_slider")}
						value={[zoomToSlider({ zoomLevel, minZoom })]}
						onValueChange={(values) =>
							onZoomChange(sliderToZoom({ sliderPosition: values[0], minZoom }))
						}
						min={0}
						max={1}
						step={0.005}
					/>
					<Tooltip delayDuration={200}>
						<TooltipTrigger asChild>
							<Button
								variant="text"
								size="icon"
								onClick={() => onZoom({ direction: "in" })}
								aria-label={t("timeline.zoom_in")}
							>
								<HugeiconsIcon icon={SearchAddIcon} />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("timeline.zoom_in")}</TooltipContent>
					</Tooltip>
				</div>
			</TooltipProvider>

			{sphereAvailable && (
				<>
					<div className="bg-border mx-1 h-6 w-px" />
					<TooltipProvider delayDuration={500}>
						<Tooltip delayDuration={200}>
							<TooltipTrigger asChild>
								<Button
									data-testid="timeline-panorama-sphere"
									variant={sphereOpen ? "secondary" : "text"}
									size="icon"
									className="rounded-sm"
									onClick={toggleSphere}
									aria-label={t("mediaInspector.sphere")}
									aria-pressed={sphereOpen}
								>
									<Globe size={16} />
								</Button>
							</TooltipTrigger>
							<TooltipContent>{t("mediaInspector.sphere")}</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				</>
			)}
		</div>
	);
}

function ToolbarButton({
	icon,
	tooltip,
	onClick,
	disabled,
	isActive,
	buttonWrapper,
	action,
}: {
	icon: React.ReactNode;
	tooltip: string;
	onClick?: ({ event }: { event: React.MouseEvent }) => void;
	disabled?: boolean;
	isActive?: boolean;
	buttonWrapper?: (button: React.ReactElement) => React.ReactElement;
	action?: TActionWithOptionalArgs;
}) {
	const { shortcuts } = useKeyboardShortcutsHelp();
	const t = useT("editor.panels");
	const shortcut = action ? shortcuts.find((s) => s.action === action) : null;

	const tooltipContent = shortcut
		? `${tooltip} (${shortcut.keys.join(` ${t("timeline.shortcut_or")} `)})`
		: tooltip;
	const button = (
		<Button
			variant={isActive ? "secondary" : "text"}
			size="icon"
			disabled={disabled}
			onClick={onClick ? (event) => onClick({ event }) : undefined}
			aria-label={tooltip}
			className={cn(
				"rounded-sm",
				disabled ? "cursor-not-allowed opacity-50" : "",
			)}
		>
			{icon}
		</Button>
	);
	const trigger = disabled ? (
		<span className="inline-flex">{button}</span>
	) : buttonWrapper ? (
		buttonWrapper(button)
	) : (
		button
	);

	return (
		<Tooltip delayDuration={200}>
			<TooltipTrigger asChild>{trigger}</TooltipTrigger>
			<TooltipContent>{tooltipContent}</TooltipContent>
		</Tooltip>
	);
}
