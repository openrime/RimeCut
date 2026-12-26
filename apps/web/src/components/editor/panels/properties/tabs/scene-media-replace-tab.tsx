"use client";

import { useCallback, useMemo } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { Video01Icon, Image02Icon } from "@hugeicons/core-free-icons";
import { toast } from "sonner";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import {
	Section,
	SectionContent,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import type { VideoElement, ImageElement, TimelineTrack } from "@/lib/timeline";
import {
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
	ZERO_MEDIA_TIME,
} from "@/lib/wasm";

function formatDuration(seconds: number): string {
	const m = Math.floor(seconds / 60);
	const s = Math.floor(seconds % 60);
	const frac = Math.round((seconds % 1) * 10);
	return m > 0 ? `${m}:${String(s).padStart(2, "0")}.${frac}` : `${s}.${frac}s`;
}

export function SceneMediaReplaceTab({
	element,
	trackId,
}: {
	element: VideoElement | ImageElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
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
					t("properties.template.duration_too_short", {
						actual: formatDuration(asset.duration),
						required: formatDuration(elementDurationSec),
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
		<div className="flex flex-col gap-1 p-3">
			<Section collapsible defaultOpen sectionKey="scene-media-replace">
				<SectionHeader>
					<SectionTitle>{t("properties.template.media")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<div className="flex flex-col gap-1">
						<span className="text-xs text-foreground flex items-center gap-1.5">
							<HugeiconsIcon
								icon={element.type === "video" ? Video01Icon : Image02Icon}
								size={12}
								className="text-muted-foreground"
							/>
							{element.name}
						</span>
						<Select value={element.mediaId} onValueChange={handleSelect}>
							<SelectTrigger className="h-7 w-full text-xs">
								<SelectValue
									placeholder={t("properties.template.select_asset")}
								/>
							</SelectTrigger>
							<SelectContent>
								{assets.length === 0 ? (
									<div className="px-2 py-1.5 text-xs text-muted-foreground">
										{t("properties.template.no_assets")}
									</div>
								) : (
									assets.map((asset) => (
										<SelectItem
											key={asset.id}
											value={asset.id}
											className="text-xs"
										>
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
										{t("properties.template.start_offset")}
									</span>
									<span className="text-[10px] text-muted-foreground">
										{formatDuration(trimStartSec)}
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
				</SectionContent>
			</Section>
		</div>
	);
}

interface SceneMediaTarget {
	elementId: string;
	trackId: string;
	name: string;
	type: "video" | "image";
	mediaId?: string;
	duration: import("@/lib/wasm").MediaTime;
}

function collectSceneMediaTargets(scene: {
	tracks: { main: TimelineTrack; overlay: TimelineTrack[] };
}): SceneMediaTarget[] {
	const marked: SceneMediaTarget[] = [];
	const all: SceneMediaTarget[] = [];
	const scanTrack = (track: TimelineTrack) => {
		for (const el of track.elements) {
			if (el.type === "video" || el.type === "image") {
				const entry: SceneMediaTarget = {
					elementId: el.id,
					trackId: track.id,
					name: el.name,
					type: el.type,
					mediaId: (el as VideoElement | ImageElement).mediaId,
					duration: el.duration,
				};
				all.push(entry);
				if ((el as VideoElement | ImageElement).replaceable === true) {
					marked.push(entry);
				}
			}
		}
	};
	scanTrack(scene.tracks.main);
	for (const track of scene.tracks.overlay) {
		scanTrack(track);
	}
	return marked.length > 0 ? marked : all;
}

function SceneMediaTargetField({ target }: { target: SceneMediaTarget }) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const videoAssets = mediaAssets.filter((a) => a.type === "video");
	const imageAssets = mediaAssets.filter((a) => a.type === "image");
	const assets = [...videoAssets, ...imageAssets];

	const currentAsset = target.mediaId
		? mediaAssets.find((a) => a.id === target.mediaId)
		: undefined;
	const durationSec = mediaTimeToSeconds({ time: target.duration });

	const handleSelect = useCallback(
		(assetId: string) => {
			const asset = mediaAssets.find((a) => a.id === assetId);
			if (asset?.duration != null && asset.duration < durationSec) {
				toast.warning(
					t("properties.template.duration_too_short", {
						actual: formatDuration(asset.duration),
						required: formatDuration(durationSec),
					}),
				);
				return;
			}

			if (!asset) return;
			void editor.timeline
				.editElement({
					trackId: target.trackId,
					elementId: target.elementId,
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
		[editor, target, mediaAssets, durationSec, t],
	);

	return (
		<div className="flex flex-col gap-1">
			<span className="text-xs text-foreground flex items-center gap-1.5">
				<HugeiconsIcon
					icon={Video01Icon}
					size={12}
					className="text-muted-foreground"
				/>
				{target.name}
				{target.mediaId && currentAsset && (
					<span className="text-[10px] text-primary">
						{t("properties.template.replaced")}
					</span>
				)}
			</span>
			<Select value={target.mediaId ?? ""} onValueChange={handleSelect}>
				<SelectTrigger className="h-7 w-full text-xs">
					<SelectValue placeholder={t("properties.template.select_asset")} />
				</SelectTrigger>
				<SelectContent>
					{assets.length === 0 ? (
						<div className="px-2 py-1.5 text-xs text-muted-foreground">
							{t("properties.template.no_assets")}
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
		</div>
	);
}

export function TemplateSceneMediaTab() {
	const t = useT("editor.panels");
	const activeScene = useEditor((e) => e.scenes.getActiveSceneOrNull());

	const targets = useMemo(() => {
		if (!activeScene) return [];
		return collectSceneMediaTargets(activeScene);
	}, [activeScene]);

	if (targets.length === 0) return null;

	return (
		<div className="flex flex-col gap-1 p-3">
			<Section collapsible defaultOpen sectionKey="template-scene-media">
				<SectionHeader>
					<SectionTitle>{t("properties.template.media")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<div className="flex flex-col gap-2">
						{targets.map((target) => (
							<SceneMediaTargetField key={target.elementId} target={target} />
						))}
					</div>
				</SectionContent>
			</Section>
		</div>
	);
}
