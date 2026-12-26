"use client";

import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	Settings05Icon,
	Video01Icon,
	TextFontIcon,
	Image02Icon,
} from "@hugeicons/core-free-icons";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { ScrollArea } from "@/components/ui/scroll-area";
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
import type {
	TemplateParamDefinition,
	TemplateParamValue,
} from "@/lib/templates/types";
import { isTemplateScene } from "@/lib/templates/scene-identity";
import type {
	TimelineElement,
	TScene,
	TextElement,
	VideoElement,
	ImageElement,
	TimelineTrack,
} from "@/lib/timeline";
import {
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
	ZERO_MEDIA_TIME,
	type MediaTime,
} from "@/lib/wasm";

export function EmptyView() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const activeScene = useEditor((e) => e.scenes.getActiveSceneOrNull());
	const templateScene = isTemplateScene(activeScene);
	const templateId = activeScene?.templateMeta?.templateId;

	const templateDef = useMemo(() => {
		if (!templateScene || !templateId) return null;
		return editor.templates.getTemplate(templateId);
	}, [editor.templates, templateScene, templateId]);

	const editableTexts =
		templateScene && activeScene ? collectEditableTexts(activeScene) : [];

	const replaceableMedia =
		templateScene && activeScene ? collectReplaceableMedia(activeScene) : [];

	const hasContent =
		templateScene &&
		(templateDef || editableTexts.length > 0 || replaceableMedia.length > 0);

	if (!activeScene || !hasContent) {
		return (
			<div className="bg-background flex h-full flex-col items-center justify-center gap-3 p-4">
				<HugeiconsIcon
					icon={Settings05Icon}
					className="text-muted-foreground/75 size-10"
					strokeWidth={1}
				/>
				<div className="flex flex-col gap-2 text-center">
					<p className="text-lg font-medium ">{t("properties.empty.title")}</p>
					<p className="text-muted-foreground text-sm text-balance">
						{t("properties.empty.description")}
					</p>
				</div>
			</div>
		);
	}

	return (
		<div className="flex h-full flex-col">
			<div className="border-b px-3 py-2">
				<p className="text-sm font-medium">
					{templateDef
						? templateDef.name
						: t("properties.template.scene_title")}
				</p>
				<p className="text-muted-foreground text-xs">
					{t("properties.template.scene_description")}
				</p>
			</div>
			<ScrollArea className="flex-1">
				<div className="flex flex-col gap-1 p-3">
					{templateDef && templateDef.params.length > 0 && (
						<TemplateParamsSection
							scene={activeScene}
							params={templateDef.params}
							appliedValues={activeScene.templateMeta?.appliedParams ?? {}}
						/>
					)}

					{editableTexts.length > 0 && (
						<EditableTextsSection items={editableTexts} />
					)}

					{replaceableMedia.length > 0 && (
						<ReplaceableMediaSection items={replaceableMedia} />
					)}
				</div>
			</ScrollArea>
		</div>
	);
}

function TemplateParamsSection({
	scene,
	params,
	appliedValues,
}: {
	scene: TScene;
	params: TemplateParamDefinition[];
	appliedValues: Record<string, TemplateParamValue>;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const [localValues, setLocalValues] = useState<
		Record<string, TemplateParamValue>
	>(() => ({ ...appliedValues }));

	const handleParamChange = useCallback(
		(paramDef: TemplateParamDefinition, value: TemplateParamValue) => {
			const previousValue = localValues[paramDef.key] ?? paramDef.default;
			const updates = new Map<
				string,
				{
					trackId: string;
					elementId: string;
					patch: TemplateElementPatch;
				}
			>();
			const allTracks = [
				scene.tracks.main,
				...scene.tracks.overlay,
				...scene.tracks.audio,
			];

			for (const binding of paramDef.bindings) {
				const { target } = binding;
				if (target.type !== "element-prop") continue;

				const track = allTracks.find((candidate) =>
					candidate.elements.some((element) => element.id === target.elementId),
				);
				if (!track) continue;

				const element = track.elements.find(
					(candidate) => candidate.id === target.elementId,
				);
				if (!element) continue;

				const key = `${track.id}\u0000${target.elementId}`;
				const existing = updates.get(key);
				const patch = buildTemplateElementPatch(
					target.path,
					value,
					existing?.patch.params ?? element.params,
				);
				if (!patch) continue;
				updates.set(key, {
					trackId: track.id,
					elementId: target.elementId,
					patch: mergeTemplateElementPatches(existing?.patch, patch),
				});
			}

			if (updates.size === 0) return;

			setLocalValues((prev) => ({ ...prev, [paramDef.key]: value }));
			void editor.timeline
				.updateElements({ updates: [...updates.values()] })
				.catch((error) => {
					setLocalValues((current) =>
						current[paramDef.key] === value
							? { ...current, [paramDef.key]: previousValue }
							: current,
					);
					console.error("Timeline mutation failed:", error);
				});
		},
		[editor, localValues, scene],
	);

	const groups = useMemo(() => {
		const map = new Map<string, TemplateParamDefinition[]>();
		for (const param of params) {
			const group = param.group ?? "";
			const arr = map.get(group) ?? [];
			arr.push(param);
			map.set(group, arr);
		}
		return map;
	}, [params]);

	return (
		<Section collapsible defaultOpen sectionKey="empty-view:template-params">
			<SectionHeader>
				<SectionTitle>{t("properties.template.parameters")}</SectionTitle>
			</SectionHeader>
			<SectionContent>
				<div className="flex flex-col gap-2">
					{[...groups.entries()].map(([groupName, groupParams]) => (
						<div key={groupName} className="flex flex-col gap-2">
							{groupName && (
								<span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mt-1">
									{groupName}
								</span>
							)}
							{groupParams.map((param) => (
								<TemplateParamField
									key={param.key}
									param={param}
									value={localValues[param.key] ?? param.default}
									onChange={(v) => handleParamChange(param, v)}
								/>
							))}
						</div>
					))}
				</div>
			</SectionContent>
		</Section>
	);
}

type TemplateElementPatch = {
	name?: string;
	params?: Record<string, TemplateParamValue>;
	startTime?: MediaTime;
	duration?: MediaTime;
};

function templateTimingValue(value: TemplateParamValue): MediaTime | null {
	return typeof value === "number" && Number.isInteger(value)
		? (value as MediaTime)
		: null;
}

function buildTemplateElementPatch(
	path: string,
	value: TemplateParamValue,
	currentParams: TimelineElement["params"],
): TemplateElementPatch | null {
	if (path.startsWith("params.") && path.length > "params.".length) {
		return {
			params: {
				...currentParams,
				[path.slice("params.".length)]: value,
			},
		};
	}

	if (path === "name") return { name: String(value) };
	if (path === "startTime" || path === "duration") {
		const ticks = templateTimingValue(value);
		return ticks === null ? null : { [path]: ticks };
	}
	return null;
}

function mergeTemplateElementPatches(
	current: TemplateElementPatch | undefined,
	next: TemplateElementPatch,
): TemplateElementPatch {
	if (!current) return next;
	return {
		...current,
		...next,
		...(current.params || next.params
			? { params: { ...current.params, ...next.params } }
			: {}),
	};
}
function TemplateParamField({
	param,
	value,
	onChange,
}: {
	param: TemplateParamDefinition;
	value: TemplateParamValue;
	onChange: (value: TemplateParamValue) => void;
}) {
	return (
		<div className="flex flex-col gap-1">
			<span className="text-xs text-foreground">{param.label}</span>
			{param.type === "text" && (
				<input
					type="text"
					className="bg-accent border-border h-7 w-full rounded-md border px-2 text-xs outline-none focus:border-primary"
					value={String(value)}
					placeholder={param.placeholder}
					onChange={(e) => onChange(e.target.value)}
				/>
			)}
			{param.type === "color" && (
				<div className="flex items-center gap-2">
					<input
						type="color"
						className="h-7 w-10 cursor-pointer rounded border-0 bg-transparent p-0"
						value={String(value)}
						onChange={(e) => onChange(e.target.value)}
					/>
					<input
						type="text"
						className="bg-accent border-border h-7 flex-1 rounded-md border px-2 text-xs outline-none focus:border-primary"
						value={String(value)}
						onChange={(e) => onChange(e.target.value)}
					/>
				</div>
			)}
			{param.type === "number" && (
				<input
					type="number"
					className="bg-accent border-border h-7 w-full rounded-md border px-2 text-xs outline-none focus:border-primary"
					value={Number(value)}
					min={param.min}
					max={param.max}
					step={param.step ?? 1}
					onChange={(e) => {
						const parsed = Number.parseFloat(e.target.value);
						if (!Number.isNaN(parsed)) onChange(parsed);
					}}
				/>
			)}
			{param.type === "select" && (
				<select
					className="bg-accent border-border h-7 w-full rounded-md border px-2 text-xs outline-none focus:border-primary"
					value={String(value)}
					onChange={(e) => onChange(e.target.value)}
				>
					{param.options?.map((opt) => (
						<option key={opt.value} value={opt.value}>
							{opt.label}
						</option>
					))}
				</select>
			)}
		</div>
	);
}

// ---------------------------------------------------------------------------
// Editable Texts Section (template scenes)
// ---------------------------------------------------------------------------

interface EditableTextInfo {
	elementId: string;
	trackId: string;
	name: string;
	content: string;
}

function collectEditableTexts(scene: TScene): EditableTextInfo[] {
	const results: EditableTextInfo[] = [];
	const scanTrack = (track: TimelineTrack) => {
		for (const el of track.elements) {
			if (el.type === "text" && (el as TextElement).editable) {
				results.push({
					elementId: el.id,
					trackId: track.id,
					name: el.name,
					content: String((el.params as Record<string, unknown>).content ?? ""),
				});
			}
		}
	};
	scanTrack(scene.tracks.main);
	for (const track of scene.tracks.overlay) {
		scanTrack(track);
	}
	return results;
}

function EditableTextsSection({ items }: { items: EditableTextInfo[] }) {
	const t = useT("editor.panels");
	const editor = useEditor();

	const handleTextChange = useCallback(
		(item: EditableTextInfo, value: string) => {
			void editor.timeline
				.updateElements({
					updates: [
						{
							trackId: item.trackId,
							elementId: item.elementId,
							patch: { params: { content: value } } as Partial<TimelineElement>,
						},
					],
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor],
	);

	return (
		<Section collapsible defaultOpen sectionKey="empty-view:editable-texts">
			<SectionHeader>
				<SectionTitle>{t("properties.template.editable_text")}</SectionTitle>
			</SectionHeader>
			<SectionContent>
				<div className="flex flex-col gap-2">
					{items.map((item) => (
						<EditableTextField
							key={item.elementId}
							item={item}
							onChange={handleTextChange}
						/>
					))}
				</div>
			</SectionContent>
		</Section>
	);
}

function EditableTextField({
	item,
	onChange,
}: {
	item: EditableTextInfo;
	onChange: (item: EditableTextInfo, value: string) => void;
}) {
	const [value, setValue] = useState(item.content);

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
				onChange={(e) => {
					setValue(e.target.value);
					onChange(item, e.target.value);
				}}
			/>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Replaceable Media Section (template scenes)
// ---------------------------------------------------------------------------

interface ReplaceableMediaInfo {
	elementId: string;
	trackId: string;
	name: string;
	type: "video" | "image";
	mediaId: string;
	duration: MediaTime;
	trimStart: MediaTime;
	trimEnd: MediaTime;
}

function collectReplaceableMedia(scene: TScene): ReplaceableMediaInfo[] {
	const marked: ReplaceableMediaInfo[] = [];
	const all: ReplaceableMediaInfo[] = [];
	const scanTrack = (track: TimelineTrack) => {
		if (track.type !== "video") return;
		for (const el of track.elements) {
			if (el.type === "video" || el.type === "image") {
				const entry: ReplaceableMediaInfo = {
					elementId: el.id,
					trackId: track.id,
					name: el.name,
					type: el.type as "video" | "image",
					mediaId: (el as VideoElement | ImageElement).mediaId,
					duration: el.duration,
					trimStart: el.trimStart,
					trimEnd: el.trimEnd,
				};
				all.push(entry);
				if (
					(el.type === "video" && (el as VideoElement).replaceable) ||
					(el.type === "image" && (el as ImageElement).replaceable)
				) {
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

function ReplaceableMediaSection({ items }: { items: ReplaceableMediaInfo[] }) {
	const t = useT("editor.panels");
	return (
		<Section collapsible defaultOpen sectionKey="empty-view:replaceable-media">
			<SectionHeader>
				<SectionTitle>{t("properties.template.media")}</SectionTitle>
			</SectionHeader>
			<SectionContent>
				<div className="flex flex-col gap-2">
					{items.map((item) => (
						<ReplaceableMediaField key={item.elementId} item={item} />
					))}
				</div>
			</SectionContent>
		</Section>
	);
}

function formatDuration(seconds: number): string {
	const m = Math.floor(seconds / 60);
	const s = Math.floor(seconds % 60);
	const frac = Math.round((seconds % 1) * 10);
	return m > 0 ? `${m}:${String(s).padStart(2, "0")}.${frac}` : `${s}.${frac}s`;
}

function ReplaceableMediaField({ item }: { item: ReplaceableMediaInfo }) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const videoAssets = mediaAssets.filter((a) => a.type === "video");
	const imageAssets = mediaAssets.filter((a) => a.type === "image");
	const assets =
		item.type === "video" ? [...videoAssets, ...imageAssets] : imageAssets;

	const currentAsset = mediaAssets.find((a) => a.id === item.mediaId);
	const elementDurationSec = mediaTimeToSeconds({
		time: item.duration,
	});
	const assetDurationSec = currentAsset?.duration ?? 0;
	const trimStartSec = mediaTimeToSeconds({ time: item.trimStart });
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
					trackId: item.trackId,
					elementId: item.elementId,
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
		[editor, item, mediaAssets, elementDurationSec, t],
	);

	const handleTrimStartChange = useCallback(
		(values: number[]) => {
			const newTrimStart = mediaTimeFromSeconds({ seconds: values[0] });
			if (!currentAsset) return;
			void editor.timeline
				.editElement({
					trackId: item.trackId,
					elementId: item.elementId,
					intent: {
						action: "replace-media",
						mediaId: currentAsset.id,
						mediaType: currentAsset.type,
						trimStart: newTrimStart,
						trimEnd: item.trimEnd,
					},
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		[editor, item.trackId, item.elementId, item.trimEnd, currentAsset],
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
			</span>
			<Select value={item.mediaId} onValueChange={handleSelect}>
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
	);
}
