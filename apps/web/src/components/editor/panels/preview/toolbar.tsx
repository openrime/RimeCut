"use client";

import { useState, useEffect } from "react";
import { useEditor } from "@/hooks/use-editor";
import { formatTimecodeSafe, type MediaTime } from "@/lib/wasm";
import { invokeAction } from "@/lib/actions";
import { useKeyboardShortcutsHelp } from "@/hooks/use-keyboard-shortcuts-help";
import { EditableTimecode } from "@/components/editable-timecode";
import { Button } from "@/components/ui/button";
import {
	AudioWaveIcon,
	FullScreenIcon,
	GridTableIcon,
	PauseIcon,
	PlayIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { getGuideById } from "@/lib/guides";
import { Separator } from "@/components/ui/separator";
import {
	Select,
	SelectTrigger,
	SelectContent,
	SelectItem,
	SelectSeparator,
} from "@/components/ui/select";
import { PREVIEW_ZOOM_PRESETS } from "@/lib/preview/zoom";
import { usePreviewViewport } from "./preview-viewport";
import { GridPopover } from "./guide-popover";
import { usePreviewStore } from "@/stores/preview-store";
import {
	Tooltip,
	TooltipTrigger,
	TooltipContent,
} from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n";

export function PreviewToolbar({
	onToggleFullscreen,
}: {
	onToggleFullscreen: () => void;
}) {
	const t = useT("editor.panels");
	const activeGuide = usePreviewStore((state) => state.activeGuide);
	const activeGuideDefinition = getGuideById(activeGuide);
	const scopePanelVisible = usePreviewStore((s) => s.scopePanelVisible);
	const setScopePanelVisible = usePreviewStore((s) => s.setScopePanelVisible);
	const toggleScopePanel = () => setScopePanelVisible(!scopePanelVisible);

	return (
		<div className="grid grid-cols-[1fr_auto_1fr] items-center pb-3 pt-5 px-5">
			<TimecodeDisplay />
			<PlayPauseButton />
			<div className="justify-self-end flex items-center gap-2.5">
				<ZoomSelect />
				<Separator orientation="vertical" className="h-4" />
				{/* v0.4.0 */}
				{/* <GridPopover>
					<Button
						variant={activeGuideDefinition ? "secondary" : "text"}
						size="icon"
					>
						{activeGuideDefinition ? (
							activeGuideDefinition.renderTriggerIcon()
						) : (
							<HugeiconsIcon icon={GridTableIcon} />
						)}
					</Button>
				</GridPopover> */}
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							data-testid="preview-scope-monitor"
							variant={scopePanelVisible ? "secondary" : "text"}
							size="icon"
							onClick={toggleScopePanel}
							aria-label={t("preview.toolbar.scope_monitor")}
							aria-pressed={scopePanelVisible}
						>
							<HugeiconsIcon icon={AudioWaveIcon} />
						</Button>
					</TooltipTrigger>
					<TooltipContent>{t("preview.toolbar.scope_monitor")}</TooltipContent>
				</Tooltip>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							variant="text"
							onClick={onToggleFullscreen}
							aria-label={t("preview.toolbar.fullscreen")}
						>
							<HugeiconsIcon icon={FullScreenIcon} />
						</Button>
					</TooltipTrigger>
					<TooltipContent>{t("preview.toolbar.fullscreen")}</TooltipContent>
				</Tooltip>
			</div>
		</div>
	);
}

function TimecodeDisplay() {
	const editor = useEditor();
	const totalDuration = useEditor((e) => e.timeline.getTotalDuration());
	const fps = useEditor((e) => e.project.getActive().settings.fps);
	const [currentTime, setCurrentTime] = useState<MediaTime>(() =>
		editor.playback.getCurrentTime(),
	);

	useEffect(() => {
		const unsubscribeUpdate = editor.playback.onUpdate(setCurrentTime);
		const unsubscribeSeek = editor.playback.onSeek(setCurrentTime);
		return () => {
			unsubscribeUpdate();
			unsubscribeSeek();
		};
	}, [editor.playback]);

	return (
		<div className="flex items-center">
			<EditableTimecode
				time={currentTime}
				duration={totalDuration}
				format="HH:MM:SS:FF"
				fps={fps}
				onTimeChange={({ time }) => editor.playback.seek({ time })}
				className="text-center"
			/>
			<span className="text-muted-foreground px-2 font-mono text-xs">/</span>
			<span className="text-muted-foreground font-mono text-xs">
				{formatTimecodeSafe({
					time: totalDuration,
					format: "HH:MM:SS:FF",
					rate: fps,
				})}
			</span>
		</div>
	);
}

function ZoomSelect() {
	const t = useT("editor.panels");
	const { isAtFit, zoomPercent, fitToScreen, setViewportPercent } =
		usePreviewViewport();

	const displayLabel = isAtFit ? t("preview.toolbar.fit") : `${zoomPercent}%`;

	const onValueChange = (value: string) => {
		if (value === "fit") {
			fitToScreen();
		} else {
			setViewportPercent({ percent: Number(value) });
		}
	};

	return (
		<Select
			value={isAtFit ? "fit" : String(zoomPercent)}
			onValueChange={onValueChange}
		>
			<SelectTrigger
				className="tabular-nums"
				aria-label={t("preview.toolbar.zoom")}
			>
				{displayLabel}
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="fit">{t("preview.toolbar.fit")}</SelectItem>
				<SelectSeparator />
				{PREVIEW_ZOOM_PRESETS.map((preset) => (
					<SelectItem key={preset} value={String(preset)}>
						{preset}%
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

function PlayPauseButton() {
	const t = useT("editor.panels");
	const isPlaying = useEditor((e) => e.playback.getIsPlaying());
	const { shortcuts } = useKeyboardShortcutsHelp();
	const shortcut = shortcuts.find((s) => s.action === "toggle-play");
	const baseTooltip = t("preview.toolbar.play_pause");
	const tooltipText = shortcut
		? `${baseTooltip} (${shortcut.keys.join(` ${t("timeline.shortcut_or")} `)})`
		: baseTooltip;

	return (
		<Tooltip delayDuration={200}>
			<TooltipTrigger asChild>
				<Button
					data-testid="preview-play-pause"
					variant="text"
					size="icon"
					aria-label={
						isPlaying ? t("preview.toolbar.pause") : t("preview.toolbar.play")
					}
					onClick={() => invokeAction("toggle-play")}
				>
					<HugeiconsIcon icon={isPlaying ? PauseIcon : PlayIcon} />
				</Button>
			</TooltipTrigger>
			<TooltipContent>{tooltipText}</TooltipContent>
		</Tooltip>
	);
}
