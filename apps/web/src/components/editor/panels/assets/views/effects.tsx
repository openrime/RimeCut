"use client";

import { useEffect, useRef, useCallback, useMemo, useState } from "react";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { DraggableItem } from "@/components/editor/panels/assets/draggable-item";
import { effectsRegistry, EFFECT_TARGET_ELEMENT_TYPES } from "@/lib/effects";
import { effectPreviewService } from "@/services/renderer/effect-preview";
import { useEditor } from "@/hooks/use-editor";
import { buildEffectElement } from "@/lib/timeline/element-utils";
import { EFFECT_CATEGORY_ORDER } from "@/lib/effects/types";
import type { EffectDefinition, EffectCategory } from "@/lib/effects/types";
import { cn } from "@/utils/ui";

import { useT } from "@/lib/i18n";

export function EffectsView() {
	const t = useT("editor.panels");
	const effects = effectsRegistry.getDiscoverable();
	const [activeCategory, setActiveCategory] = useState<EffectCategory | "all">(
		"all",
	);
	const [search, setSearch] = useState("");

	const categories = useMemo(() => {
		const cats = new Set<EffectCategory>();
		for (const e of effects) cats.add(e.category);
		return EFFECT_CATEGORY_ORDER.filter((c) => cats.has(c));
	}, [effects]);

	const filtered = useMemo(() => {
		let list = effects;
		if (activeCategory !== "all") {
			list = list.filter((e) => e.category === activeCategory);
		}
		if (search.trim()) {
			const q = search.trim().toLowerCase();
			list = list.filter(
				(e) =>
					e.name.toLowerCase().includes(q) ||
					e.keywords.some((k) => k.toLowerCase().includes(q)),
			);
		}
		return list;
	}, [effects, activeCategory, search]);

	const grouped = useMemo(() => {
		if (activeCategory !== "all" || search.trim()) return null;
		const map = new Map<EffectCategory, EffectDefinition[]>();
		for (const e of filtered) {
			const arr = map.get(e.category) ?? [];
			arr.push(e);
			map.set(e.category, arr);
		}
		return EFFECT_CATEGORY_ORDER.filter((c) => map.has(c)).map((c) => ({
			category: c,
			label: t(`assets.effects.categories.${c}`),
			effects: map.get(c) ?? [],
		}));
	}, [filtered, activeCategory, search, t]);

	return (
		<PanelView
			title={t("assets.effects.title")}
			actions={
				<input
					type="text"
					placeholder={t("assets.effects.search_placeholder")}
					value={search}
					onChange={(e) => setSearch(e.target.value)}
					className="bg-accent border-border h-7 w-32 rounded-md border px-2 text-xs outline-none focus:border-primary"
				/>
			}
		>
			<div className="flex flex-col gap-2">
				{/* Category pills */}
				<div className="flex flex-wrap gap-1">
					<CategoryPill
						label={t("assets.effects.category_all")}
						active={activeCategory === "all"}
						onClick={() => setActiveCategory("all")}
					/>
					{categories.map((cat) => (
						<CategoryPill
							key={cat}
							label={t(`assets.effects.categories.${cat}`)}
							active={activeCategory === cat}
							onClick={() =>
								setActiveCategory(activeCategory === cat ? "all" : cat)
							}
						/>
					))}
				</div>

				{/* Grouped view */}
				{grouped
					? grouped.map((group) => (
							<div key={group.category} className="flex flex-col gap-1.5">
								<span className="text-muted-foreground text-xs font-medium uppercase tracking-wider px-0.5">
									{group.label}
								</span>
								<EffectsGrid effects={group.effects} />
							</div>
						))
					: filtered.length > 0 && <EffectsGrid effects={filtered} />}

				{filtered.length === 0 && (
					<p className="text-muted-foreground py-6 text-center text-sm">
						{t("assets.effects.empty")}
					</p>
				)}
			</div>
		</PanelView>
	);
}

function CategoryPill({
	label,
	active,
	onClick,
}: {
	label: string;
	active: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className={cn(
				"rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors cursor-pointer",
				active
					? "bg-primary text-primary-foreground"
					: "bg-accent text-muted-foreground hover:text-foreground",
			)}
		>
			{label}
		</button>
	);
}

function EffectsGrid({ effects }: { effects: EffectDefinition[] }) {
	return (
		<div
			className="grid gap-2"
			style={{ gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))" }}
		>
			{effects.map((effect) => (
				<EffectItem key={effect.type} effect={effect} />
			))}
		</div>
	);
}

function EffectPreviewCanvas({ effectType }: { effectType: string }) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const isVisibleRef = useRef(false);
	const renderedRef = useRef(false);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;

		const render = () => {
			if (!canvasRef.current || !isVisibleRef.current) return;
			effectPreviewService.renderPreview({
				effectType,
				params: {},
				targetCanvas: canvasRef.current,
			});
			renderedRef.current = true;
		};

		const observer = new IntersectionObserver(
			(entries) => {
				const visible = !!entries[0]?.isIntersecting;
				isVisibleRef.current = visible;
				if (visible && !renderedRef.current) {
					render();
				}
			},
			{ threshold: 0.1 },
		);
		observer.observe(canvas);

		const unsubGlobal = effectPreviewService.onPreviewImageReady({
			callback: () => {
				renderedRef.current = false;
				if (isVisibleRef.current) render();
			},
		});

		return () => {
			observer.disconnect();
			unsubGlobal();
		};
	}, [effectType]);

	return <canvas ref={canvasRef} className="size-full" />;
}

function EffectItem({ effect }: { effect: EffectDefinition }) {
	const editor = useEditor();

	const handleAddToTimeline = useCallback(() => {
		const selectedElements = editor.selection.getSelectedElements();
		if (selectedElements.length === 1) {
			const selected = selectedElements[0];
			if (selected) {
				void editor.timeline
					.addClipEffect({
						trackId: selected.trackId,
						elementId: selected.elementId,
						effectType: effect.type,
					})
					.catch((error) => console.error("Timeline mutation failed:", error));
				return;
			}
		}

		const currentTime = editor.playback.getCurrentTime();
		const element = buildEffectElement({
			effectType: effect.type,
			startTime: currentTime,
		});

		void editor.timeline
			.insertElement({
				placement: { mode: "auto", trackType: "effect" },
				element,
			})
			.catch((error) => console.error("Timeline mutation failed:", error));
	}, [editor, effect.type]);

	const preview = <EffectPreviewCanvas effectType={effect.type} />;

	return (
		<DraggableItem
			name={effect.name}
			preview={preview}
			dragData={{
				id: effect.type,
				name: effect.name,
				type: "effect",
				effectType: effect.type,
				targetElementTypes: EFFECT_TARGET_ELEMENT_TYPES,
			}}
			onAddToTimeline={handleAddToTimeline}
			aspectRatio={1}
			isRounded
			variant="card"
			containerClassName="w-full"
		/>
	);
}
