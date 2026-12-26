"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { transitionsRegistry } from "@/lib/transitions";
import { useEditor } from "@/hooks/use-editor";
import type {
	TransitionDefinition,
	TransitionCategory,
} from "@/lib/transitions/types";
import { TICKS_PER_SECOND, roundMediaTime } from "@/lib/wasm";
import { toast } from "sonner";
import { cn } from "@/utils/ui";
import { transitionPreviewService } from "@/services/renderer/transition-preview";

import { useT } from "@/lib/i18n";

const DEFAULT_TRANSITION_DURATION = TICKS_PER_SECOND;

const CATEGORY_ORDER: TransitionCategory[] = [
	"fade",
	"wipe",
	"slide",
	"zoom",
	"distort",
	"blur",
	"stylize",
	"3d",
	"gl-transitions",
];

export function TransitionsView() {
	const t = useT("editor.panels");
	const transitions = transitionsRegistry.getAll();
	const [activeCategory, setActiveCategory] = useState<
		TransitionCategory | "all"
	>("all");
	const [search, setSearch] = useState("");

	const categories = useMemo(() => {
		const cats = new Set<TransitionCategory>();
		for (const t of transitions) cats.add(t.category);
		return CATEGORY_ORDER.filter((c) => cats.has(c));
	}, [transitions]);

	const filtered = useMemo(() => {
		let list = transitions;
		if (activeCategory !== "all") {
			list = list.filter((t) => t.category === activeCategory);
		}
		if (search.trim()) {
			const q = search.trim().toLowerCase();
			list = list.filter(
				(t) =>
					t.name.toLowerCase().includes(q) ||
					t.keywords.some((k) => k.toLowerCase().includes(q)),
			);
		}
		return list;
	}, [transitions, activeCategory, search]);

	const grouped = useMemo(() => {
		if (activeCategory !== "all" || search.trim()) return null;
		const map = new Map<TransitionCategory, TransitionDefinition[]>();
		for (const t of filtered) {
			const arr = map.get(t.category) ?? [];
			arr.push(t);
			map.set(t.category, arr);
		}
		return CATEGORY_ORDER.filter((c) => map.has(c)).map((c) => ({
			category: c,
			label: t(`assets.transitions.categories.${c}`),
			transitions: map.get(c) ?? [],
		}));
	}, [filtered, activeCategory, search, t]);

	return (
		<PanelView
			title={t("assets.transitions.title")}
			actions={
				<input
					type="text"
					placeholder={t("assets.transitions.search_placeholder")}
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
						label={t("assets.transitions.category_all")}
						active={activeCategory === "all"}
						onClick={() => setActiveCategory("all")}
					/>
					{categories.map((cat) => (
						<CategoryPill
							key={cat}
							label={t(`assets.transitions.categories.${cat}`)}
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
								<TransitionsGrid transitions={group.transitions} />
							</div>
						))
					: filtered.length > 0 && <TransitionsGrid transitions={filtered} />}

				{filtered.length === 0 && (
					<p className="text-muted-foreground py-6 text-center text-sm">
						{t("assets.transitions.empty")}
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

function TransitionsGrid({
	transitions,
}: {
	transitions: TransitionDefinition[];
}) {
	return (
		<div
			className="grid gap-2"
			style={{ gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))" }}
		>
			{transitions.map((transition) => (
				<TransitionItem key={transition.type} transition={transition} />
			))}
		</div>
	);
}

function TransitionPreviewCanvas({
	transitionType,
}: {
	transitionType: string;
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const isHoveringRef = useRef(false);
	const renderedStaticRef = useRef(false);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;

		const renderStatic = () => {
			if (!canvasRef.current) return;
			transitionPreviewService.drawStaticPreview(canvasRef.current);
			renderedStaticRef.current = true;
		};

		const observer = new IntersectionObserver(
			(entries) => {
				if (entries[0]?.isIntersecting && !renderedStaticRef.current) {
					renderStatic();
				}
			},
			{ threshold: 0.1 },
		);
		observer.observe(canvas);

		const unsubReady = transitionPreviewService.onReady(() => {
			renderedStaticRef.current = false;
			if (isHoveringRef.current && canvasRef.current) {
				transitionPreviewService.registerAnimation(
					canvasRef.current,
					transitionType,
				);
			} else {
				renderStatic();
			}
		});

		return () => {
			observer.disconnect();
			unsubReady();
			if (canvasRef.current) {
				transitionPreviewService.unregisterAnimation(canvasRef.current);
			}
		};
	}, [transitionType]);

	const handleMouseEnter = useCallback(() => {
		isHoveringRef.current = true;
		const canvas = canvasRef.current;
		if (!canvas || !transitionPreviewService.isReady) return;
		transitionPreviewService.registerAnimation(canvas, transitionType);
	}, [transitionType]);

	const handleMouseLeave = useCallback(() => {
		isHoveringRef.current = false;
		const canvas = canvasRef.current;
		if (!canvas) return;
		transitionPreviewService.unregisterAnimation(canvas);
	}, []);

	return (
		<canvas
			ref={canvasRef}
			width={192}
			height={108}
			className="size-full rounded-md"
			onMouseEnter={handleMouseEnter}
			onMouseLeave={handleMouseLeave}
		/>
	);
}

function TransitionItem({ transition }: { transition: TransitionDefinition }) {
	const editor = useEditor();
	const t = useT("editor.panels");

	const handleAddToTimeline = useCallback(() => {
		void editor.timeline
			.applyTransition({
				transitionType: transition.type,
				duration: DEFAULT_TRANSITION_DURATION,
				selection: editor.selection.getSelectedElements(),
				playheadTime: roundMediaTime({
					time: editor.playback.getCurrentTime(),
				}),
				existingPolicy: "change-type",
			})
			.then((result) => {
				if (result.status !== "failed") return;
				if (
					result.error.detail?.reason === "element-not-found" &&
					result.error.message === "transition pair not found"
				)
					toast.warning(t("assets.transitions.no_target"));
				else toast.error(result.error.message);
			})
			.catch((error) => {
				console.error("Failed to apply transition:", error);
				toast.error(error instanceof Error ? error.message : String(error));
			});
	}, [editor, transition.type, t]);

	return (
		<button
			type="button"
			data-testid={`transition-asset-${transition.type}`}
			aria-label={t("assets.transitions.add_title", { name: transition.name })}
			className="group relative flex flex-col items-center gap-1.5 rounded-md p-1.5 hover:bg-accent transition-colors cursor-pointer"
			onClick={handleAddToTimeline}
			title={t("assets.transitions.add_title", { name: transition.name })}
		>
			<div className="relative flex h-16 w-full items-center justify-center rounded-md border border-border/50 overflow-hidden bg-black">
				<TransitionPreviewCanvas transitionType={transition.type} />
				<div className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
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
			</div>
			<span className="text-muted-foreground group-hover:text-foreground text-xs leading-tight text-center transition-colors">
				{transition.name}
			</span>
		</button>
	);
}
