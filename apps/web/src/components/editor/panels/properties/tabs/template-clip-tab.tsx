"use client";

import { useCallback, useMemo, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	TextFontIcon,
	Video01Icon,
	Image02Icon,
} from "@hugeicons/core-free-icons";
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
import type { TemplateClipElement } from "@/lib/timeline";
import type { MediaAsset } from "@/lib/media/types";
import {
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
	ZERO_MEDIA_TIME,
	type MediaTime,
} from "@/lib/wasm";

export function TemplateClipTab({
	element,
	trackId,
}: {
	element: TemplateClipElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const { editableTexts, replaceableMedia } = element.templateMeta;

	return (
		<div className="flex flex-col gap-1 p-3">
			<div className="mb-2">
				<p className="text-sm font-medium">{element.templateMeta.name}</p>
				<p className="text-muted-foreground text-xs">
					{t("properties.template.clip_description")}
				</p>
			</div>

			{editableTexts.length > 0 && (
				<Section collapsible defaultOpen sectionKey="template-clip:texts">
					<SectionHeader>
						<SectionTitle>{t("properties.template.text")}</SectionTitle>
					</SectionHeader>
					<SectionContent>
						<div className="flex flex-col gap-2">
							{editableTexts.map((item) => (
								<TextOverrideField
									key={item.elementId}
									element={element}
									trackId={trackId}
									item={item}
								/>
							))}
						</div>
					</SectionContent>
				</Section>
			)}

			<Section collapsible defaultOpen sectionKey="template-clip:media">
				<SectionHeader>
					<SectionTitle>{t("properties.template.media")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					{replaceableMedia.length > 0 ? (
						<div className="flex flex-col gap-2">
							{replaceableMedia.map((item) => (
								<MediaOverrideField
									key={item.elementId}
									element={element}
									trackId={trackId}
									item={item}
								/>
							))}
						</div>
					) : (
						<MediaReplaceForClip element={element} trackId={trackId} />
					)}
				</SectionContent>
			</Section>
		</div>
	);
}

function TextOverrideField({
	element,
	trackId,
	item,
}: {
	element: TemplateClipElement;
	trackId: string;
	item: TemplateClipElement["templateMeta"]["editableTexts"][number];
}) {
	const editor = useEditor();
	const currentValue =
		element.textOverrides[item.elementId] ?? item.currentText;
	const [value, setValue] = useState(currentValue);

	const handleChange = useCallback(
		(newValue: string) => {
			setValue(newValue);
			void editor.timeline
				.editElement({
					trackId,
					elementId: element.id,
					intent: {
						action: "set-template-override",
						targetElementId: item.elementId,
						override: { kind: "text", value: newValue },
					},
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor, trackId, element, item.elementId],
	);

	return (
		<div className="flex flex-col gap-1">
			<span className="text-xs text-foreground flex items-center gap-1.5">
				<HugeiconsIcon
					icon={TextFontIcon}
					size={12}
					className="text-muted-foreground"
				/>
				{item.name}
			</span>
			<input
				type="text"
				className="bg-accent border-border h-7 w-full rounded-md border px-2 text-xs outline-none focus:border-primary"
				value={value}
				onChange={(e) => handleChange(e.target.value)}
			/>
		</div>
	);
}

function useMediaAssetsForType(type: "video" | "image") {
	const mediaAssets = useEditor((e) => e.media.getAssets());
	return mediaAssets.filter((a) =>
		type === "video" ? a.type === "video" : a.type === "image",
	);
}

function AssetSelect({
	assets,
	value,
	onSelect,
	placeholder,
}: {
	assets: MediaAsset[];
	value: string | undefined;
	onSelect: (assetId: string) => void;
	placeholder: string;
}) {
	const t = useT("editor.panels");
	return (
		<Select value={value ?? ""} onValueChange={onSelect}>
			<SelectTrigger className="h-7 w-full text-xs">
				<SelectValue placeholder={placeholder} />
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
	);
}

function getRequiredDuration(
	element: TemplateClipElement,
	targetElementId: string,
): MediaTime {
	const allTracks = [
		element.templateScene.tracks.main,
		...element.templateScene.tracks.overlay,
	];
	for (const track of allTracks) {
		const found = track.elements.find((el) => el.id === targetElementId);
		if (found) return found.duration as MediaTime;
	}
	return element.duration as MediaTime;
}

function formatDuration(seconds: number): string {
	const m = Math.floor(seconds / 60);
	const s = Math.floor(seconds % 60);
	const frac = Math.round((seconds % 1) * 10);
	return m > 0 ? `${m}:${String(s).padStart(2, "0")}.${frac}` : `${s}.${frac}s`;
}

function MediaOverrideField({
	element,
	trackId,
	item,
}: {
	element: TemplateClipElement;
	trackId: string;
	item: TemplateClipElement["templateMeta"]["replaceableMedia"][number];
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const videoAssets = useMediaAssetsForType("video");
	const imageAssets = useMediaAssetsForType("image");
	const assets =
		item.type === "video" ? [...videoAssets, ...imageAssets] : imageAssets;

	const currentOverride = element.mediaOverrides[item.elementId];
	const currentTrimStart =
		element.mediaTrimStartOverrides?.[item.elementId] ?? ZERO_MEDIA_TIME;

	const requiredDuration = getRequiredDuration(element, item.elementId);
	const requiredDurationSec = mediaTimeToSeconds({ time: requiredDuration });

	const selectedAsset = currentOverride
		? mediaAssets.find((a) => a.id === currentOverride)
		: undefined;
	const assetDurationSec = selectedAsset?.duration ?? 0;
	const maxTrimStartSec = Math.max(0, assetDurationSec - requiredDurationSec);

	const handleSelect = useCallback(
		(assetId: string) => {
			const asset = mediaAssets.find((a) => a.id === assetId);
			if (asset?.duration != null && asset.duration < requiredDurationSec) {
				toast.warning(
					t("properties.template.duration_too_short", {
						actual: formatDuration(asset.duration),
						required: formatDuration(requiredDurationSec),
					}),
				);
				return;
			}

			void editor.timeline
				.editElement({
					trackId,
					elementId: element.id,
					intent: {
						action: "set-template-override",
						targetElementId: item.elementId,
						override: {
							kind: "media",
							mediaId: assetId,
							trimStart: ZERO_MEDIA_TIME,
						},
					},
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[
			editor,
			trackId,
			element,
			item.elementId,
			mediaAssets,
			requiredDurationSec,
			t,
		],
	);

	const handleTrimStartChange = useCallback(
		(values: number[]) => {
			const newTrimStart = mediaTimeFromSeconds({ seconds: values[0] });
			if (!currentOverride) return;
			void editor.timeline
				.editElement({
					trackId,
					elementId: element.id,
					intent: {
						action: "set-template-override",
						targetElementId: item.elementId,
						override: {
							kind: "media",
							mediaId: currentOverride,
							trimStart: newTrimStart,
						},
					},
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor, trackId, element.id, item.elementId, currentOverride],
	);

	return (
		<div className="flex flex-col gap-1">
			<span className="text-xs text-foreground flex items-center gap-1.5">
				<HugeiconsIcon
					icon={item.type === "video" ? Video01Icon : Image02Icon}
					size={12}
					className="text-muted-foreground"
				/>
				{item.name}
				{currentOverride && (
					<span className="text-[10px] text-primary">
						{t("properties.template.replaced")}
					</span>
				)}
			</span>
			<AssetSelect
				assets={assets}
				value={currentOverride}
				onSelect={handleSelect}
				placeholder={t("properties.template.select_asset")}
			/>
			{currentOverride &&
				selectedAsset?.duration != null &&
				maxTrimStartSec > 0 && (
					<div className="flex flex-col gap-1 mt-1">
						<div className="flex items-center justify-between">
							<span className="text-[10px] text-muted-foreground">
								{t("properties.template.start_offset")}
							</span>
							<span className="text-[10px] text-muted-foreground">
								{formatDuration(mediaTimeToSeconds({ time: currentTrimStart }))}
							</span>
						</div>
						<Slider
							value={[mediaTimeToSeconds({ time: currentTrimStart })]}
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

function MediaReplaceForClip({
	element,
	trackId,
}: {
	element: TemplateClipElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const videoAssets = useMediaAssetsForType("video");
	const imageAssets = useMediaAssetsForType("image");
	const allVisualAssets = [...videoAssets, ...imageAssets];

	const targetElementId = useMemo(() => {
		const allTracks = [
			element.templateScene.tracks.main,
			...element.templateScene.tracks.overlay,
		];
		for (const track of allTracks) {
			const found = track.elements.find(
				(el) => el.type === "video" || el.type === "image",
			);
			if (found) return found.id;
		}
		return "__main_media__";
	}, [element.templateScene]);

	const currentOverride = element.mediaOverrides[targetElementId];
	const currentTrimStart =
		element.mediaTrimStartOverrides?.[targetElementId] ?? ZERO_MEDIA_TIME;

	const requiredDuration = getRequiredDuration(element, targetElementId);
	const requiredDurationSec = mediaTimeToSeconds({ time: requiredDuration });

	const selectedAsset = currentOverride
		? mediaAssets.find((a) => a.id === currentOverride)
		: undefined;
	const assetDurationSec = selectedAsset?.duration ?? 0;
	const maxTrimStartSec = Math.max(0, assetDurationSec - requiredDurationSec);

	const handleSelect = useCallback(
		(assetId: string) => {
			const asset = mediaAssets.find((a) => a.id === assetId);
			if (asset?.duration != null && asset.duration < requiredDurationSec) {
				toast.warning(
					t("properties.template.duration_too_short", {
						actual: formatDuration(asset.duration),
						required: formatDuration(requiredDurationSec),
					}),
				);
				return;
			}

			void editor.timeline
				.editElement({
					trackId,
					elementId: element.id,
					intent: {
						action: "set-template-override",
						targetElementId,
						override: {
							kind: "media",
							mediaId: assetId,
							trimStart: ZERO_MEDIA_TIME,
						},
					},
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[
			editor,
			trackId,
			element,
			targetElementId,
			mediaAssets,
			requiredDurationSec,
			t,
		],
	);

	const handleTrimStartChange = useCallback(
		(values: number[]) => {
			const newTrimStart = mediaTimeFromSeconds({ seconds: values[0] });
			if (!currentOverride) return;
			void editor.timeline
				.editElement({
					trackId,
					elementId: element.id,
					intent: {
						action: "set-template-override",
						targetElementId,
						override: {
							kind: "media",
							mediaId: currentOverride,
							trimStart: newTrimStart,
						},
					},
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor, trackId, element.id, targetElementId, currentOverride],
	);

	return (
		<div className="flex flex-col gap-1">
			<span className="text-xs text-foreground flex items-center gap-1.5">
				<HugeiconsIcon
					icon={Video01Icon}
					size={12}
					className="text-muted-foreground"
				/>
				{t("properties.template.replace_media")}
			</span>
			<AssetSelect
				assets={allVisualAssets}
				value={currentOverride}
				onSelect={handleSelect}
				placeholder={t("properties.template.select_asset")}
			/>
			{currentOverride &&
				selectedAsset?.duration != null &&
				maxTrimStartSec > 0 && (
					<div className="flex flex-col gap-1 mt-1">
						<div className="flex items-center justify-between">
							<span className="text-[10px] text-muted-foreground">
								{t("properties.template.start_offset")}
							</span>
							<span className="text-[10px] text-muted-foreground">
								{formatDuration(mediaTimeToSeconds({ time: currentTrimStart }))}
							</span>
						</div>
						<Slider
							value={[mediaTimeToSeconds({ time: currentTrimStart })]}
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
