"use client";

import { useEffect, useRef, useCallback, useMemo, useState } from "react";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { effectPreviewService } from "@/services/renderer/effect-preview";
import { useEditor } from "@/hooks/use-editor";
import { buildEffectElement } from "@/lib/timeline/element-utils";
import { useFileUpload } from "@/hooks/use-file-upload";
import { Button } from "@/components/ui/button";
import { useCustomLutsStore } from "@/stores/custom-luts-store";
import { HugeiconsIcon } from "@hugeicons/react";
import { CloudUploadIcon, Delete02Icon } from "@hugeicons/core-free-icons";
import {
	LUT_CATALOG,
	LUT_CATEGORY_ORDER,
	type LutCategory,
	type LutEntry,
} from "@/lib/luts/catalog";
import { cn } from "@/utils/ui";

import { toast } from "sonner";
import { useT } from "@/lib/i18n";
import type { ParamValues } from "@/lib/params";

export function LutsView() {
	const t = useT("editor.panels");
	const activeProject = useEditor((editor) => editor.project.getActive());
	const [activeCategory, setActiveCategory] = useState<LutCategory | "all">(
		"all",
	);
	const [search, setSearch] = useState("");

	const { customLuts, loadCustomLuts, addCustomLut } = useCustomLutsStore();
	const [isImporting, setIsImporting] = useState(false);

	useEffect(() => {
		void loadCustomLuts(activeProject.metadata.id);
	}, [loadCustomLuts, activeProject.metadata.id]);

	const { openFilePicker, fileInputProps } = useFileUpload({
		accept: "image/png,.png,.cube",
		multiple: true,
		onFilesSelected: async (files) => {
			if (!files || files.length === 0) return;
			setIsImporting(true);
			try {
				for (const file of files) {
					await addCustomLut(file, activeProject.metadata.id);
				}
				// Switch to custom category to show newly imported LUTs
				setActiveCategory("custom");
			} catch (err) {
				toast.error(
					err instanceof Error ? err.message : t("assets.luts.import_failed"),
				);
			} finally {
				setIsImporting(false);
			}
		},
	});

	const allLuts = useMemo(() => {
		return [...LUT_CATALOG, ...customLuts];
	}, [customLuts]);

	const categories = useMemo(() => {
		const cats = new Set<LutCategory>();
		for (const e of allLuts) cats.add(e.category);
		return LUT_CATEGORY_ORDER.filter((c) => cats.has(c));
	}, [allLuts]);

	const filtered = useMemo(() => {
		let list = allLuts;
		if (activeCategory !== "all") {
			list = list.filter((e) => e.category === activeCategory);
		}
		if (search.trim()) {
			const q = search.trim().toLowerCase();
			list = list.filter(
				(e) =>
					e.name.toLowerCase().includes(q) ||
					(e.subcategory?.toLowerCase().includes(q) ?? false),
			);
		}
		return list;
	}, [allLuts, activeCategory, search]);

	const grouped = useMemo(() => {
		if (activeCategory !== "all" || search.trim()) return null;
		const map = new Map<LutCategory, LutEntry[]>();
		for (const e of filtered) {
			const arr = map.get(e.category) ?? [];
			arr.push(e);
			map.set(e.category, arr);
		}
		return LUT_CATEGORY_ORDER.filter((c) => map.has(c)).map((c) => ({
			category: c,
			label: t(`assets.luts.categories.${c}`),
			luts: map.get(c) ?? [],
		}));
	}, [filtered, activeCategory, search, t]);

	return (
		<>
			<input {...fileInputProps} />
			<PanelView
				title={t("assets.luts.title")}
				actions={
					<div className="flex items-center gap-2">
						<input
							type="text"
							placeholder={t("assets.luts.search_placeholder")}
							value={search}
							onChange={(e) => setSearch(e.target.value)}
							className="bg-accent border-border h-7 w-32 rounded-md border px-2 text-xs outline-none focus:border-primary"
						/>
						<Button
							variant="outline"
							size="sm"
							onClick={openFilePicker}
							disabled={isImporting}
							className="h-7 gap-1.5 px-2.5 text-xs"
						>
							<HugeiconsIcon icon={CloudUploadIcon} size={14} />
							{t("assets.luts.import")}
						</Button>
					</div>
				}
			>
				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap gap-1">
						<CategoryPill
							label={t("assets.luts.category_all")}
							active={activeCategory === "all"}
							onClick={() => setActiveCategory("all")}
						/>
						{categories.map((cat) => (
							<CategoryPill
								key={cat}
								label={t(`assets.luts.categories.${cat}`)}
								active={activeCategory === cat}
								onClick={() =>
									setActiveCategory(activeCategory === cat ? "all" : cat)
								}
							/>
						))}
					</div>

					{grouped
						? grouped.map((group) => (
								<div key={group.category} className="flex flex-col gap-1.5">
									<span className="text-muted-foreground text-xs font-medium uppercase tracking-wider px-0.5">
										{group.label}
									</span>
									<LutsGrid luts={group.luts} />
								</div>
							))
						: filtered.length > 0 && <LutsGrid luts={filtered} />}

					{filtered.length === 0 && (
						<p className="text-muted-foreground py-6 text-center text-sm">
							{t("assets.luts.empty")}
						</p>
					)}
				</div>
			</PanelView>
		</>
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

function LutsGrid({ luts }: { luts: LutEntry[] }) {
	return (
		<div
			className="grid gap-2"
			style={{ gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))" }}
		>
			{luts.map((lut) => (
				<LutItem key={lut.path} lut={lut} />
			))}
		</div>
	);
}

function LutPreviewCanvas({ lut }: { lut: LutEntry }) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const isVisibleRef = useRef(false);
	const renderedRef = useRef(false);
	const auxTextureId = lut.format === "cube-3d" ? undefined : `aux:${lut.path}`;
	const params = useMemo((): ParamValues => {
		if (lut.format === "cube-3d") {
			if (!lut.id) throw new Error("Cube LUT asset ID is missing");
			return { lutAssetId: lut.id, lutFormat: "cube-3d", intensity: 1.0 };
		}
		return {
			lutFile: lut.path,
			lutFormat: lut.format ?? "png-2d",
			intensity: 1.0,
		};
	}, [lut]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;

		const render = () => {
			if (!canvasRef.current || !isVisibleRef.current) return;
			effectPreviewService.renderPreview({
				effectType: "effect-lut",
				params,
				targetCanvas: canvasRef.current,
			});
			renderedRef.current = true;
		};

		const observer = new IntersectionObserver(
			(entries) => {
				const visible = !!entries[0]?.isIntersecting;
				isVisibleRef.current = visible;
				if (visible && !renderedRef.current) {
					if (auxTextureId)
						effectPreviewService.ensureAuxTextureLoading(auxTextureId);
					render();
				}
			},
			{ threshold: 0.1 },
		);
		observer.observe(canvas);

		const unsubAux = auxTextureId
			? effectPreviewService.onAuxTextureReady({
					auxTextureId,
					callback: () => {
						renderedRef.current = false;
						render();
					},
				})
			: () => {};
		const unsubGlobal = effectPreviewService.onPreviewImageReady({
			callback: () => {
				renderedRef.current = false;
				if (isVisibleRef.current) render();
			},
		});

		return () => {
			observer.disconnect();
			unsubAux();
			unsubGlobal();
		};
	}, [params, auxTextureId]);

	return <canvas ref={canvasRef} className="size-full" />;
}

function LutItem({ lut }: { lut: LutEntry }) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const { removeCustomLut } = useCustomLutsStore();
	const activeProject = editor.project.getActive();

	const lutParams = useCallback((): ParamValues => {
		if (lut.format === "cube-3d") {
			if (!lut.id) throw new Error("Cube LUT asset ID is missing");
			return { lutAssetId: lut.id, lutFormat: "cube-3d", intensity: 1.0 };
		}
		return {
			lutFile: lut.path,
			lutFormat: lut.format ?? "png-2d",
			intensity: 1.0,
		};
	}, [lut]);
	const handleAddToTimeline = useCallback(() => {
		const selectedElements = editor.selection.getSelectedElements();
		if (selectedElements.length === 1) {
			const selected = selectedElements[0];
			if (selected) {
				void editor.timeline
					.addClipEffect({
						trackId: selected.trackId,
						elementId: selected.elementId,
						effectType: "effect-lut",
						initialParams: lutParams(),
					})
					.catch((error) => console.error("Timeline mutation failed:", error));
				return;
			}
		}

		const currentTime = editor.playback.getCurrentTime();
		const element = buildEffectElement({
			effectType: "effect-lut",
			startTime: currentTime,
		});
		element.params = lutParams();
		element.name = lut.name;

		void editor.timeline
			.insertElement({
				placement: { mode: "auto", trackType: "effect" },
				element,
			})
			.catch((error) => console.error("Timeline mutation failed:", error));
	}, [editor, lut, lutParams]);

	return (
		<div className="group relative flex flex-col items-center gap-1 rounded-md p-1.5 hover:bg-accent transition-colors">
			<button
				type="button"
				className="relative aspect-square w-full overflow-hidden rounded-sm bg-accent cursor-pointer"
				onClick={handleAddToTimeline}
				aria-label={t("assets.luts.add_title", { name: lut.name })}
				title={t("assets.luts.add_title", { name: lut.name })}
			>
				<LutPreviewCanvas lut={lut} />
				<div className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity">
					<svg
						aria-hidden="true"
						width="20"
						height="20"
						viewBox="0 0 20 20"
						fill="none"
						className="text-white"
					>
						<path
							d="M10 4v12M4 10h12"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
						/>
					</svg>
				</div>
			</button>
			<span
				className="text-muted-foreground group-hover:text-foreground w-full truncate text-center text-[0.65rem] leading-tight transition-colors"
				title={lut.name}
			>
				{lut.name}
			</span>
			{lut.category === "custom" && lut.id && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						if (!lut.id) return;
						void removeCustomLut(
							lut.id,
							activeProject.metadata.id,
							activeProject,
						).catch((error) => {
							toast.error(
								error instanceof Error
									? error.message
									: t("assets.luts.remove_failed"),
							);
						});
					}}
					className="absolute top-2 right-2 rounded-md bg-black/60 p-1 text-white opacity-0 hover:bg-destructive group-hover:opacity-100 transition-all z-10"
					aria-label={t("assets.luts.delete_custom")}
					title={t("assets.luts.delete_custom")}
				>
					<HugeiconsIcon icon={Delete02Icon} size={12} />
				</button>
			)}
		</div>
	);
}
