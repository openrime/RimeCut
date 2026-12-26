"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { DraggableItem } from "@/components/editor/panels/assets/draggable-item";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { useMovementPresets } from "@/hooks/use-movement-presets";
import { applyMovementPreset } from "@/lib/movement";
import { isEligiblePanoramaVideo } from "@/lib/movement/eligibility";
import { findTrackInSceneTracks } from "@/lib/timeline";
import type { MovementPreset } from "@rimecut/api";
import { toast } from "sonner";
import { cn } from "@/utils/ui";
import { HugeiconsIcon } from "@hugeicons/react";
import { Rotate01Icon } from "@hugeicons/core-free-icons";

export function MovementView() {
	const presets = useMovementPresets();
	const t = useT("editor.panels");
	const [activeCategory, setActiveCategory] = useState<string | "all">("all");
	const [search, setSearch] = useState("");
	const [activePresetId, setActivePresetId] = useState<string | null>(null);

	const handlePlayPreset = useCallback((id: string) => {
		setActivePresetId(id);
	}, []);

	const handleStopPreset = useCallback((id: string) => {
		setActivePresetId((curr) => (curr === id ? null : curr));
	}, []);

	const handleTogglePreset = useCallback((id: string) => {
		setActivePresetId((curr) => (curr === id ? null : id));
	}, []);

	const categories = useMemo(() => {
		const cats = new Set<string>();
		for (const p of presets) {
			if (p.category) cats.add(p.category);
		}
		return Array.from(cats);
	}, [presets]);

	const filtered: readonly MovementPreset[] = useMemo(() => {
		let list: readonly MovementPreset[] = presets;
		if (activeCategory !== "all") {
			list = list.filter((p) => p.category === activeCategory);
		}
		if (search.trim()) {
			const q = search.trim().toLowerCase();
			list = list.filter((p) => {
				const label = t(p.label).toLowerCase();
				const id = p.id.toLowerCase();
				return label.includes(q) || id.includes(q);
			});
		}
		return list;
	}, [presets, activeCategory, search, t]);

	const grouped = useMemo(() => {
		if (activeCategory !== "all" || search.trim()) return null;
		const map = new Map<string, MovementPreset[]>();
		for (const p of filtered) {
			const cat = p.category || "other";
			const arr = map.get(cat) ?? [];
			arr.push(p);
			map.set(cat, arr);
		}
		return categories
			.filter((c) => map.has(c))
			.map((c) => ({
				category: c,
				label: t(c),
				presets: (map.get(c) ?? []) as readonly MovementPreset[],
			}));
	}, [filtered, activeCategory, search, categories, t]);

	if (presets.length === 0) {
		return (
			<PanelView title={t("assets.movement.title")}>
				<div className="flex h-48 flex-col items-center justify-center p-4 text-center">
					<HugeiconsIcon
						icon={Rotate01Icon}
						className="size-8 text-muted-foreground/50 mb-2"
					/>
					<p className="text-sm font-medium text-muted-foreground">
						{t("assets.movement.empty_title")}
					</p>
					<p className="text-xs text-muted-foreground/75 mt-1 max-w-xs">
						{t("assets.movement.empty_desc")}
					</p>
				</div>
			</PanelView>
		);
	}

	return (
		<PanelView
			title={t("assets.movement.title")}
			actions={
				<input
					type="text"
					placeholder={t("assets.movement.search_placeholder")}
					value={search}
					onChange={(e) => {
						setActivePresetId(null);
						setSearch(e.target.value);
					}}
					className="bg-accent border-border h-7 w-32 rounded-md border px-2 text-xs outline-none focus:border-primary"
					aria-label={t("assets.movement.search_placeholder")}
				/>
			}
		>
			<div className="flex flex-col gap-2">
				{/* Category pills */}
				{categories.length > 1 && (
					<div className="flex flex-wrap gap-1">
						<CategoryPill
							label={t("assets.movement.category_all")}
							active={activeCategory === "all"}
							onClick={() => {
								setActivePresetId(null);
								setActiveCategory("all");
							}}
						/>
						{categories.map((cat) => (
							<CategoryPill
								key={cat}
								label={t(cat)}
								active={activeCategory === cat}
								onClick={() => {
									setActivePresetId(null);
									setActiveCategory(activeCategory === cat ? "all" : cat);
								}}
							/>
						))}
					</div>
				)}

				{/* Grouped or flat list */}
				{grouped
					? grouped.map((group) => (
							<div key={group.category} className="flex flex-col gap-1.5">
								<span className="text-muted-foreground text-xs font-medium uppercase tracking-wider px-0.5">
									{group.label}
								</span>
								<MovementGrid
									presets={group.presets}
									activePresetId={activePresetId}
									onPlayPreset={handlePlayPreset}
									onStopPreset={handleStopPreset}
									onTogglePreset={handleTogglePreset}
								/>
							</div>
						))
					: filtered.length > 0 && (
							<MovementGrid
								presets={filtered}
								activePresetId={activePresetId}
								onPlayPreset={handlePlayPreset}
								onStopPreset={handleStopPreset}
								onTogglePreset={handleTogglePreset}
							/>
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
				"h-6 px-2.5 rounded-full text-xs font-medium transition-colors",
				active
					? "bg-primary text-primary-foreground"
					: "bg-muted text-muted-foreground hover:text-foreground",
			)}
		>
			{label}
		</button>
	);
}

function MovementGrid({
	presets,
	activePresetId,
	onPlayPreset,
	onStopPreset,
	onTogglePreset,
}: {
	presets: readonly MovementPreset[];
	activePresetId: string | null;
	onPlayPreset: (id: string) => void;
	onStopPreset: (id: string) => void;
	onTogglePreset: (id: string) => void;
}) {
	return (
		<div className="grid grid-cols-2 gap-2">
			{presets.map((preset) => (
				<MovementItem
					key={preset.id}
					preset={preset}
					isPlaying={activePresetId === preset.id}
					onPlay={() => onPlayPreset(preset.id)}
					onStop={() => onStopPreset(preset.id)}
					onToggle={() => onTogglePreset(preset.id)}
				/>
			))}
		</div>
	);
}

function MovementPreviewCard({
	preset,
	isPlaying,
	onPlay,
	onStop,
	onToggle,
}: {
	preset: MovementPreset;
	isPlaying: boolean;
	onPlay: () => void;
	onStop: () => void;
	onToggle: () => void;
}) {
	const t = useT("editor.panels");
	const videoRef = useRef<HTMLVideoElement>(null);
	const [videoError, setVideoError] = useState(false);
	const [posterError, setPosterError] = useState(false);

	const hasVideo = Boolean(preset.previewVideo) && !videoError;
	const hasPoster = Boolean(preset.thumbnail) && !posterError;

	// Native video playback lifecycle (no autoPlay attribute, single-source of truth)
	useEffect(() => {
		const video = videoRef.current;
		if (!video) return;
		let stopped = false;
		if (isPlaying && hasVideo) {
			video.currentTime = 0;
			video.play().catch((err: unknown) => {
				if (
					stopped ||
					(err instanceof DOMException && err.name === "AbortError")
				)
					return;
				setVideoError(true);
				onStop();
			});
		}
		return () => {
			stopped = true;
			video.pause();
		};
	}, [isPlaying, hasVideo, onStop]);

	const durationSec = (preset.duration / 120_000).toFixed(1);
	const channelKeys = Object.keys(preset.channels);
	const labelBadges: string[] = [];
	if (channelKeys.some((k) => k.includes("fov")))
		labelBadges.push(t("assets.movement.badge_fov"));
	if (channelKeys.some((k) => k.includes("pan")))
		labelBadges.push(t("assets.movement.badge_pan"));
	if (channelKeys.some((k) => k.includes("tilt")))
		labelBadges.push(t("assets.movement.badge_tilt"));

	return (
		<button
			type="button"
			aria-label={t(preset.label)}
			onClick={hasVideo ? onToggle : undefined}
			onMouseEnter={() => {
				if (
					hasVideo &&
					!window.matchMedia("(prefers-reduced-motion: reduce)").matches
				)
					onPlay();
			}}
			onMouseLeave={onStop}
			onFocus={() => {
				if (
					hasVideo &&
					!window.matchMedia("(prefers-reduced-motion: reduce)").matches
				)
					onPlay();
			}}
			onBlur={onStop}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					onStop();
				}
			}}
			className="relative size-full overflow-hidden rounded-md bg-linear-to-br from-neutral-800 via-neutral-900 to-neutral-950 flex flex-col items-center justify-center p-2 border border-white/5 group-hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary transition-colors cursor-pointer select-none text-left"
		>
			{hasPoster && preset.thumbnail ? (
				<Image
					src={preset.thumbnail}
					alt=""
					unoptimized
					fill
					sizes="160px"
					className="object-cover pointer-events-none"
					onError={() => setPosterError(true)}
				/>
			) : (
				<>
					<div className="absolute inset-0 bg-primary/5 opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none" />
					<div className="relative flex items-center justify-center size-8 rounded-full bg-white/5 border border-white/10 group-hover:scale-110 transition-transform pointer-events-none">
						<HugeiconsIcon
							icon={Rotate01Icon}
							className="size-4 text-primary group-hover:rotate-45 transition-transform duration-300"
						/>
					</div>
				</>
			)}

			{hasVideo && isPlaying && (
				<video
					ref={videoRef}
					src={preset.previewVideo}
					muted
					loop
					playsInline
					className="absolute inset-0 size-full object-cover pointer-events-none"
					onError={() => {
						setVideoError(true);
						onStop();
					}}
				/>
			)}

			<div className="absolute bottom-1.5 inset-x-1.5 z-10 flex items-center justify-between text-[10px] pointer-events-none">
				{labelBadges.length > 0 ? (
					<span className="font-mono text-white/70 text-[9px] truncate max-w-[65px] bg-black/60 backdrop-blur-xs px-1 py-0.5 rounded">
						{labelBadges.join(" • ")}
					</span>
				) : (
					<span />
				)}
				<span className="bg-black/60 backdrop-blur-xs text-white/80 font-mono px-1 py-0.5 rounded text-[9px]">
					{t("assets.movement.duration_seconds", { seconds: durationSec })}
				</span>
			</div>
		</button>
	);
}

function MovementItem({
	preset,
	isPlaying,
	onPlay,
	onStop,
	onToggle,
}: {
	preset: MovementPreset;
	isPlaying: boolean;
	onPlay: () => void;
	onStop: () => void;
	onToggle: () => void;
}) {
	const editor = useEditor();
	const t = useT("editor.panels");
	const name = t(preset.label);

	const handleAddToTimeline = useCallback(async () => {
		const currentTime = editor.playback.getCurrentTime();
		const tracks = editor.scenes.getActiveScene().tracks;
		const mediaAssets = editor.media.getAssets();

		// Check selected element first
		const selectedElements = editor.selection.getSelectedElements();
		let targetTrackId: string | null = null;
		let targetElementId: string | null = null;
		let targetStartTime = 0;

		if (selectedElements.length === 1) {
			const sel = selectedElements[0];
			const track = findTrackInSceneTracks({ tracks, trackId: sel.trackId });
			const element = track?.elements.find((el) => el.id === sel.elementId);
			if (element && element.type === "video") {
				const mediaAsset =
					mediaAssets.find((a) => a.id === element.mediaId) ?? null;
				if (isEligiblePanoramaVideo({ element, mediaAsset })) {
					targetTrackId = sel.trackId;
					targetElementId = sel.elementId;
					targetStartTime = currentTime - element.startTime;
				}
			}
		}

		// If no selected eligible element, check playhead across tracks
		if (!targetTrackId || !targetElementId) {
			const allTracks = [...tracks.overlay, tracks.main];
			for (const track of allTracks) {
				if (track.type !== "video") continue;
				for (const element of track.elements) {
					if (
						element.type === "video" &&
						currentTime >= element.startTime &&
						currentTime < element.startTime + element.duration
					) {
						const mediaAsset =
							mediaAssets.find((a) => a.id === element.mediaId) ?? null;
						if (isEligiblePanoramaVideo({ element, mediaAsset })) {
							targetTrackId = track.id;
							targetElementId = element.id;
							targetStartTime = currentTime - element.startTime;
							break;
						}
					}
				}
				if (targetTrackId && targetElementId) break;
			}
		}

		if (!targetTrackId || !targetElementId) {
			toast.error(t("assets.movement.no_eligible_clip"));
			return;
		}

		try {
			await applyMovementPreset({
				trackId: targetTrackId,
				elementId: targetElementId,
				preset,
				startTime: targetStartTime,
				startPolicy: "clamp-to-element",
			});
			toast.success(t("assets.movement.applied"));
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: t("assets.movement.error_apply"),
			);
		}
	}, [editor, preset, t]);

	const preview = (
		<MovementPreviewCard
			key={`${preset.id}:${preset.previewVideo ?? ""}:${preset.thumbnail ?? ""}`}
			preset={preset}
			isPlaying={isPlaying}
			onPlay={onPlay}
			onStop={onStop}
			onToggle={onToggle}
		/>
	);

	return (
		<DraggableItem
			name={name}
			preview={preview}
			dragData={{
				id: preset.id,
				name,
				type: "movement",
				preset,
				targetElementTypes: ["video"],
			}}
			onDragStart={onStop}
			onAddToTimeline={handleAddToTimeline}
			aspectRatio={16 / 9}
			isRounded
			className="group relative cursor-pointer"
		/>
	);
}
