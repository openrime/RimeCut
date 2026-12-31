"use client";

import { useEffect, useRef, useState } from "react";
import type { ParamValues } from "@/lib/params";
import type { Effect } from "@/lib/effects/types";
import type { EffectElement, VisualElement } from "@/lib/timeline";
import { effectsRegistry } from "@/lib/effects";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { useElementPreview } from "@/hooks/use-element-preview";
import {
	Section,
	SectionContent,
	SectionHeader,
	SectionTitle,
	SectionFields,
} from "@/components/section";
import { PropertyParamField } from "../components/property-param-field";
import { Button } from "@/components/ui/button";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	Delete02Icon,
	ViewIcon,
	ViewOffSlashIcon,
	MagicWand05Icon,
} from "@hugeicons/core-free-icons";
import { cn } from "@/utils/ui";
import { Separator } from "@/components/ui/separator";
import { useAssetsPanelStore } from "@/stores/assets-panel-store";

export function StandaloneEffectTab({
	element,
	trackId,
}: {
	element: EffectElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const pendingPreviewRef = useRef(false);
	const { renderElement, previewUpdates, commit } = useElementPreview({
		trackId,
		elementId: element.id,
		fallback: element,
	});

	useEffect(
		() => () => {
			if (!pendingPreviewRef.current) return;
			pendingPreviewRef.current = false;
			editor.timeline.discardParameterPreview({
				trackId,
				elementId: element.id,
			});
		},
		[editor, element.id, trackId],
	);

	const effect: Effect = {
		id: element.id,
		type: element.effectType,
		params: element.params,
		enabled: true,
	};

	const previewParam = (key: string) => (value: number | string | boolean) => {
		pendingPreviewRef.current = true;
		previewUpdates({
			params: { ...(renderElement as EffectElement).params, [key]: value },
		});
	};

	const handleCommit = () => {
		pendingPreviewRef.current = false;
		commit();
	};

	return (
		<div className="flex flex-col h-full">
			<div className="border-b px-3.5 h-11 shrink-0 flex items-center">
				<SectionTitle>{t("properties.effects.standalone_title")}</SectionTitle>
			</div>
			<EffectSection
				effect={effect}
				renderParams={(renderElement as EffectElement).params}
				previewParam={previewParam}
				onCommit={handleCommit}
			/>
		</div>
	);
}

export function ClipEffectsTab({
	element,
	trackId,
	filter,
	emptyText,
	emptyTextKey,
	title,
	titleKey,
	onAddClick,
}: {
	element: VisualElement;
	trackId: string;
	filter?: (effect: Effect) => boolean;
	emptyText?: string;
	emptyTextKey?: string;
	title?: string;
	titleKey?: string;
	onAddClick?: () => void;
}) {
	const t = useT("editor.panels");
	const [dragIndex, setDragIndex] = useState<number | null>(null);
	const [dropIndex, setDropIndex] = useState<number | null>(null);
	const pendingPreviewRef = useRef(false);
	const editor = useEditor();
	const { renderElement, previewUpdates, commit } = useElementPreview({
		trackId,
		elementId: element.id,
		fallback: element,
	});

	useEffect(
		() => () => {
			if (!pendingPreviewRef.current) return;
			pendingPreviewRef.current = false;
			editor.timeline.discardEffectPreview({
				trackId,
				elementId: element.id,
			});
		},
		[editor, element.id, trackId],
	);

	const effects: Effect[] = (renderElement as VisualElement).effects ?? [];

	const getRenderParams = ({ effectId }: { effectId: string }): ParamValues => {
		return (
			(renderElement as VisualElement).effects?.find((ef) => ef.id === effectId)
				?.params ??
			effects.find((ef) => ef.id === effectId)?.params ??
			{}
		);
	};

	const buildPreviewParam =
		(effectId: string) =>
		(key: string) =>
		(value: number | string | boolean) => {
			const updatedEffects = (
				(renderElement as VisualElement).effects ?? []
			).map((existing) =>
				existing.id !== effectId
					? existing
					: { ...existing, params: { ...existing.params, [key]: value } },
			);
			pendingPreviewRef.current = true;
			previewUpdates({ effects: updatedEffects });
		};

	const handleCommit = () => {
		pendingPreviewRef.current = false;
		commit();
	};

	const handleDragStart = ({ index }: { index: number }) => setDragIndex(index);

	const handleDragOver = ({
		event,
		index,
	}: {
		event: React.DragEvent;
		index: number;
	}) => {
		event.preventDefault();
		if (index !== dropIndex) setDropIndex(index);
	};

	const handleDrop = ({ toIndex }: { toIndex: number }) => {
		if (dragIndex !== null && dragIndex !== toIndex) {
			pendingPreviewRef.current = false;
			void editor.timeline
				.reorderClipEffects({
					trackId,
					elementId: element.id,
					fromIndex: dragIndex,
					toIndex,
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		}
		setDragIndex(null);
		setDropIndex(null);
	};

	const handleDragEnd = () => {
		setDragIndex(null);
		setDropIndex(null);
	};

	return (
		<div className="flex flex-col h-full">
			<div className="border-b px-3.5 h-11 shrink-0 flex items-center justify-between">
				<SectionTitle>
					{title ?? t(titleKey ?? "properties.tab.effects")}
				</SectionTitle>
				{onAddClick &&
					effects.filter((e) => (filter ? filter(e) : true)).length > 0 && (
						<Button
							variant="ghost"
							size="sm"
							onClick={onAddClick}
							className="h-6 px-2 text-xs text-primary"
						>
							[+]
						</Button>
					)}
			</div>
			{effects.filter((e) => (filter ? filter(e) : true)).length === 0 ? (
				<EmptyView
					text={emptyText}
					textKey={emptyTextKey}
					onAddClick={onAddClick}
				/>
			) : (
				<ul className="flex flex-col">
					{effects.map((effect, index) => {
						if (filter && !filter(effect)) return null;

						const resolvedDragIndex = dragIndex ?? -1;
						const isDragging = dragIndex === index;
						const isDropTarget =
							dropIndex === index && dragIndex !== null && dragIndex !== index;
						const showTopDropIndicator =
							isDropTarget && index < resolvedDragIndex;
						const showBottomDropIndicator =
							isDropTarget && index > resolvedDragIndex;

						return (
							<li
								key={effect.id}
								draggable
								onDragStart={() => handleDragStart({ index })}
								onDragOver={(event) => handleDragOver({ event, index })}
								onDrop={() => handleDrop({ toIndex: index })}
								onDragEnd={handleDragEnd}
								className={cn(
									"group list-none",
									isDragging && "opacity-40",
									showTopDropIndicator && "border-t-2 border-primary",
									showBottomDropIndicator && "border-b-2 border-primary",
								)}
							>
								<EffectSection
									effect={effect}
									renderParams={getRenderParams({ effectId: effect.id })}
									previewParam={buildPreviewParam(effect.id)}
									onCommit={handleCommit}
									onToggle={() => {
										pendingPreviewRef.current = false;
										void editor.timeline
											.toggleClipEffect({
												trackId,
												elementId: element.id,
												effectId: effect.id,
											})
											.catch((error) =>
												console.error("Timeline mutation failed:", error),
											);
									}}
									onRemove={() => {
										pendingPreviewRef.current = false;
										void editor.timeline
											.removeClipEffect({
												trackId,
												elementId: element.id,
												effectId: effect.id,
											})
											.catch((error) =>
												console.error("Timeline mutation failed:", error),
											);
									}}
								/>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

function EmptyView({
	text,
	textKey,
	onAddClick,
}: {
	text?: string;
	textKey?: string;
	onAddClick?: () => void;
}) {
	const t = useT("editor.panels");
	const setActiveTab = useAssetsPanelStore((s) => s.setActiveTab);

	return (
		<div className="flex flex-col h-full items-center justify-center gap-4 text-center">
			<HugeiconsIcon
				icon={MagicWand05Icon}
				className="size-10 text-muted-foreground"
				strokeWidth={1}
			/>
			<div className="flex flex-col gap-2">
				<h3 className="font-medium text-foreground">
					{text || t(textKey ?? "properties.effects.no_effects")}
				</h3>
				<p className="text-muted-foreground text-sm text-balance max-w-44">
					{t("properties.effects.empty_hint")}
				</p>
			</div>
			<Button
				variant="default"
				size="sm"
				onClick={onAddClick || (() => setActiveTab("effects"))}
			>
				{t("properties.effects.open_panel")}
			</Button>
		</div>
	);
}

function EffectSection({
	effect,
	renderParams,
	previewParam,
	onCommit,
	onToggle,
	onRemove,
}: {
	effect: Effect;
	renderParams: ParamValues;
	previewParam: (key: string) => (value: number | string | boolean) => void;
	onCommit: () => void;
	onToggle?: () => void;
	onRemove?: () => void;
}) {
	const t = useT("editor.panels");
	const definition = effectsRegistry.get(effect.type);

	return (
		<Section
			collapsible
			sectionKey={
				onToggle ? `clip-effect:${effect.id}` : `standalone-effect:${effect.id}`
			}
			showTopBorder={false}
		>
			<SectionHeader
				className={cn(onToggle && "cursor-move")}
				trailing={
					onToggle && (
						<div className="flex items-center gap-1">
							<Button
								variant={effect.enabled ? "secondary" : "ghost"}
								size="icon"
								aria-label={t("properties.effects.toggle_effect", {
									name: definition.name,
								})}
								onClick={onToggle}
							>
								<HugeiconsIcon
									icon={effect.enabled ? ViewIcon : ViewOffSlashIcon}
								/>
							</Button>
							<Button
								variant="ghost"
								size="icon"
								aria-label={t("properties.effects.remove_effect", {
									name: definition.name,
								})}
								onClick={onRemove}
							>
								<HugeiconsIcon icon={Delete02Icon} />
							</Button>
						</div>
					)
				}
			>
				<SectionTitle
					className={cn(onToggle && !effect.enabled && "text-muted-foreground")}
				>
					{definition.name}
				</SectionTitle>
			</SectionHeader>
			<SectionContent
				className={cn("p-0", onToggle && !effect.enabled && "opacity-50")}
			>
				<SectionFields>
					{definition.params.map((param) => (
						<div key={param.key} className="flex flex-col gap-3.5">
							<div className="px-4">
								<PropertyParamField
									param={param}
									value={renderParams[param.key] ?? param.default}
									onPreview={previewParam(param.key)}
									onCommit={onCommit}
								/>
							</div>
							<Separator />
						</div>
					))}
				</SectionFields>
			</SectionContent>
		</Section>
	);
}
