"use client";

import { Children, useCallback, useId, useRef, useState } from "react";
import Image from "next/image";
import { toast } from "sonner";
import type { PropertyTabContext } from "@rimecut/api";
import { useT } from "@/lib/i18n";
import { usePreferencesStore } from "@/stores/preferences-store";
import {
	collectMediaInspectorTabs,
	effectiveMediaInspectorTab,
} from "../components/media-inspector-tabs";
import { useEditor } from "@/hooks/use-editor";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { getPropertySourceTime } from "@/lib/plugins/property-source-time";
import { useElementPreview } from "@/hooks/use-element-preview";
import { processMediaAssets } from "@/lib/media/processing";
import { getAssetThumbnailUrl } from "@/lib/media/thumbnail";
import type { MediaAsset } from "@/lib/media/types";
import type { VideoElement, ImageElement, TimelineTrack } from "@/lib/timeline";
import {
	ZERO_MEDIA_TIME,
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
} from "@/lib/wasm";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	Image02Icon,
	Video01Icon,
	CloudUploadIcon,
} from "@hugeicons/core-free-icons";
import { cn } from "@/utils/ui";

interface MediaElementInfo {
	elementId: string;
	trackId: string;
	mediaId: string;
	name: string;
	type: "video" | "image";
}

function collectMediaElements({
	tracks,
}: {
	tracks: {
		overlay: TimelineTrack[];
		main: TimelineTrack;
		audio: TimelineTrack[];
	};
}): MediaElementInfo[] {
	const results: MediaElementInfo[] = [];

	const scanTrack = (track: TimelineTrack) => {
		if (track.type !== "video") return;
		for (const el of track.elements) {
			if (el.type === "video" || el.type === "image") {
				results.push({
					elementId: el.id,
					trackId: track.id,
					mediaId: el.mediaId,
					name: el.name,
					type: el.type,
				});
			}
		}
	};

	scanTrack(tracks.main);
	for (const track of tracks.overlay) {
		scanTrack(track);
	}

	return results;
}

function MediaThumbnail({
	asset,
	type,
}: {
	asset: MediaAsset | undefined;
	type: "video" | "image";
}) {
	const thumbUrl = getAssetThumbnailUrl(asset);

	if (thumbUrl) {
		return (
			<div className="relative h-16 w-24 shrink-0 overflow-hidden rounded bg-muted">
				<Image
					src={thumbUrl}
					alt={asset?.name ?? ""}
					fill
					sizes="96px"
					className="object-cover"
					unoptimized
				/>
			</div>
		);
	}

	const icon = type === "video" ? Video01Icon : Image02Icon;
	return (
		<div className="flex h-16 w-24 shrink-0 items-center justify-center rounded bg-muted">
			<HugeiconsIcon icon={icon} className="text-muted-foreground size-6" />
		</div>
	);
}

function ReplaceMediaButton({
	elementId,
	trackId,
	accept,
}: {
	elementId: string;
	trackId: string;
	accept: string;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const activeProject = useEditor((e) => e.project.getActive());
	const inputRef = useRef<HTMLInputElement>(null);
	const [isProcessing, setIsProcessing] = useState(false);

	const handleReplace = useCallback(
		async (files: File[]) => {
			if (!files.length || !activeProject) return;

			setIsProcessing(true);
			try {
				const replaced = await editor.timeline.importAndReplaceMedia({
					trackId,
					elementId,
					prepare: async () => {
						const processed = await processMediaAssets({
							sources: [{ kind: "file", file: files[0] }],
						});
						return processed[0] ?? null;
					},
				});
				if (replaced) toast.success(t("properties.media.replaced_toast"));
			} catch (error) {
				console.error("Failed to replace media:", error);
				toast.error(t("properties.media.replace_failed_toast"));
			} finally {
				setIsProcessing(false);
			}
		},
		[editor, activeProject, trackId, elementId, t],
	);

	return (
		<>
			<input
				ref={inputRef}
				type="file"
				accept={accept}
				style={{ display: "none" }}
				onChange={(e) => {
					const files = Array.from(e.target.files ?? []);
					if (files.length > 0) handleReplace(files);
					if (e.target) e.target.value = "";
				}}
			/>
			<Button
				variant="outline"
				size="sm"
				disabled={isProcessing}
				onClick={() => inputRef.current?.click()}
				className="shrink-0"
			>
				<HugeiconsIcon icon={CloudUploadIcon} size={14} />
				{isProcessing
					? t("properties.media.replacing")
					: t("properties.media.replace")}
			</Button>
		</>
	);
}

export { collectMediaElements, type MediaElementInfo };

export function MediaElementRow({
	info,
	asset,
	isSelected,
}: {
	info: MediaElementInfo;
	asset: MediaAsset | undefined;
	isSelected: boolean;
}) {
	const t = useT("editor.panels");
	const accept = info.type === "video" ? "video/*" : "image/*";

	return (
		<div
			className={cn(
				"flex items-center gap-2 rounded-md border p-2",
				isSelected && "border-primary/50 bg-accent/30",
			)}
		>
			<MediaThumbnail asset={asset} type={info.type} />
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="truncate text-xs font-medium">{info.name}</span>
				<span className="text-muted-foreground text-xs capitalize">
					{t(`properties.media.type.${info.type}`)}
					{asset?.duration != null
						? ` · ${Math.floor(asset.duration / 60)}:${String(Math.floor(asset.duration % 60)).padStart(2, "0")}`
						: ""}
				</span>
			</div>
			<ReplaceMediaButton
				elementId={info.elementId}
				trackId={info.trackId}
				accept={accept}
			/>
		</div>
	);
}

export function MediaTab({
	element: committedElement,
	trackId,
}: {
	element: VideoElement | ImageElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const { renderElement: element } = useElementPreview({
		trackId,
		elementId: committedElement.id,
		fallback: committedElement,
	});
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const currentAsset = mediaAssets.find((a) => a.id === element.mediaId);
	const isReplaceable =
		(element as VideoElement | ImageElement).replaceable === true;

	return (
		<div className="flex h-full min-h-0 flex-col gap-3 p-3">
			<div className="flex items-center gap-2 rounded-md border p-2">
				<MediaThumbnail asset={currentAsset} type={element.type} />
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="truncate text-xs font-medium">{element.name}</span>
					<span className="text-muted-foreground text-xs capitalize">
						{t(`properties.media.type.${element.type}`)}
						{currentAsset?.duration != null
							? ` · ${Math.floor(currentAsset.duration / 60)}:${String(Math.floor(currentAsset.duration % 60)).padStart(2, "0")}`
							: ""}
					</span>
				</div>
			</div>
			{isReplaceable && (
				<ReplaceableAssetSelect element={element} trackId={trackId} />
			)}
			<MediaTabPluginExtensions element={element} mediaAsset={currentAsset} />
		</div>
	);
}

/** Host tabs share the media region; legacy plugin extensions retain their own content. */
function MediaTabPluginExtensions({
	element,
	mediaAsset,
}: {
	element: VideoElement | ImageElement;
	mediaAsset: MediaAsset | undefined;
}) {
	const t = useT("editor.panels");
	const preferred = usePreferencesStore((state) => state.mediaInspectorTab);
	const setPreferred = usePreferencesStore(
		(state) => state.setMediaInspectorTab,
	);
	const regionId = useId();
	const context: PropertyTabContext = {
		elementType: element.type,
		element: {
			id: element.id,
			params: (element.params ?? {}) as Record<string, unknown>,
			animations: element.animations as Record<string, unknown> | undefined,
			startTime: element.startTime,
			duration: element.duration,
			trimStart: element.trimStart,
		},
		mediaAsset: mediaAsset as Record<string, unknown> | undefined,
		sourceTimeAtTimeline: (timelineTime) =>
			getPropertySourceTime(element, timelineTime),
	};
	const extensions = injectionDispatcher.dispatch(
		"ui.mediaTabExtensions",
		context,
	);
	const tabs = collectMediaInspectorTabs(
		injectionDispatcher.dispatch("ui.mediaInspectorTabs", context).flat(),
	);
	const active = effectiveMediaInspectorTab(tabs, preferred);
	if (!active && extensions.every((node) => node == null)) return null;

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-3">
			{active && (
				<div className="flex min-h-0 flex-1 flex-col gap-2">
					<div
						role="tablist"
						aria-label={t("mediaInspector.label")}
						className="bg-muted flex shrink-0 gap-1 rounded-md p-1"
					>
						{tabs.map((tab) => (
							<button
								key={tab.id}
								type="button"
								role="tab"
								id={`${regionId}-tab-${tab.id}`}
								aria-selected={active.id === tab.id}
								aria-controls={`${regionId}-panel`}
								tabIndex={active.id === tab.id ? 0 : -1}
								className={cn(
									"flex-1 rounded px-2 py-1 text-xs",
									active.id === tab.id &&
										"bg-background text-foreground shadow-sm",
								)}
								onClick={() => setPreferred(tab.id)}
								onKeyDown={(event) => {
									const index = tabs.findIndex((item) => item.id === tab.id);
									const nextIndex =
										event.key === "ArrowRight"
											? (index + 1) % tabs.length
											: event.key === "ArrowLeft"
												? (index + tabs.length - 1) % tabs.length
												: event.key === "Home"
													? 0
													: event.key === "End"
														? tabs.length - 1
														: undefined;
									if (nextIndex === undefined) return;
									event.preventDefault();
									setPreferred(tabs[nextIndex].id);
									event.currentTarget.ownerDocument
										.getElementById(`${regionId}-tab-${tabs[nextIndex].id}`)
										?.focus();
								}}
							>
								{tab.label}
							</button>
						))}
					</div>
					<div
						role="tabpanel"
						id={`${regionId}-panel`}
						aria-labelledby={`${regionId}-tab-${active.id}`}
						className="flex min-h-0 flex-1 flex-col"
					>
						{active.content}
					</div>
				</div>
			)}
			{Children.map(extensions, (node) =>
				node == null ? null : (
					<div className="flex min-h-0 flex-1 flex-col">{node}</div>
				),
			)}
		</div>
	);
}

function formatMediaDuration(seconds: number): string {
	const m = Math.floor(seconds / 60);
	const s = Math.floor(seconds % 60);
	const frac = Math.round((seconds % 1) * 10);
	return m > 0 ? `${m}:${String(s).padStart(2, "0")}.${frac}` : `${s}.${frac}s`;
}

function ReplaceableAssetSelect({
	element,
	trackId,
}: {
	element: VideoElement | ImageElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const assetSelectId = useId();
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const videoAssets = mediaAssets.filter((a) => a.type === "video");
	const imageAssets = mediaAssets.filter((a) => a.type === "image");
	const assets =
		element.type === "video" ? [...videoAssets, ...imageAssets] : imageAssets;

	const currentAsset = mediaAssets.find((a) => a.id === element.mediaId);
	const elementDurationSec = mediaTimeToSeconds({ time: element.duration });
	const assetDurationSec = currentAsset?.duration ?? 0;
	const trimStartSec = mediaTimeToSeconds({ time: element.trimStart });
	const maxTrimStartSec = Math.max(0, assetDurationSec - elementDurationSec);

	const handleSelect = useCallback(
		(assetId: string) => {
			const asset = mediaAssets.find((a) => a.id === assetId);
			if (asset?.duration != null && asset.duration < elementDurationSec) {
				toast.warning(
					t("properties.media.duration_too_short", {
						actual: formatMediaDuration(asset.duration),
						required: formatMediaDuration(elementDurationSec),
					}),
				);
				return;
			}

			if (!asset) return;
			void editor.timeline
				.editElement({
					trackId,
					elementId: element.id,
					intent: {
						action: "replace-media",
						mediaId: assetId,
						mediaType: asset.type,
						name: asset.name,
						trimStart: ZERO_MEDIA_TIME,
						trimEnd: ZERO_MEDIA_TIME,
					},
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor, trackId, element, mediaAssets, elementDurationSec, t],
	);

	const handleTrimStartChange = useCallback(
		(values: number[]) => {
			const newTrimStart = mediaTimeFromSeconds({ seconds: values[0] });
			if (!currentAsset) return;
			void editor.timeline
				.editElement({
					trackId,
					elementId: element.id,
					intent: {
						action: "replace-media",
						mediaId: currentAsset.id,
						mediaType: currentAsset.type,
						trimStart: newTrimStart,
						trimEnd: element.trimEnd,
					},
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor, trackId, element.id, element.trimEnd, currentAsset],
	);

	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={assetSelectId} className="text-xs text-foreground">
				{t("properties.media.replace_media")}
			</label>
			<Select value={element.mediaId} onValueChange={handleSelect}>
				<SelectTrigger id={assetSelectId} className="h-7 w-full text-xs">
					<SelectValue placeholder={t("properties.media.select_asset")} />
				</SelectTrigger>
				<SelectContent>
					{assets.length === 0 ? (
						<div className="px-2 py-1.5 text-xs text-muted-foreground">
							{t("properties.media.no_assets")}
						</div>
					) : (
						assets.map((asset) => (
							<SelectItem key={asset.id} value={asset.id} className="text-xs">
								{asset.name}
							</SelectItem>
						))
					)}
				</SelectContent>
			</Select>
			{currentAsset?.duration != null && maxTrimStartSec > 0 && (
				<div className="flex flex-col gap-1 mt-1">
					<div className="flex items-center justify-between">
						<span className="text-[10px] text-muted-foreground">
							{t("properties.media.start_offset")}
						</span>
						<span className="text-[10px] text-muted-foreground">
							{formatMediaDuration(trimStartSec)}
						</span>
					</div>
					<Slider
						value={[trimStartSec]}
						min={0}
						max={maxTrimStartSec}
						step={0.1}
						onValueChange={handleTrimStartChange}
					/>
				</div>
			)}
		</div>
	);
}
