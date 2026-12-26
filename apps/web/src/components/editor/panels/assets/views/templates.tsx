"use client";

import Image from "next/image";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { useEditor } from "@/hooks/use-editor";
import type { EditorCore } from "@/core";
import { useTemplateStore } from "@/stores/template-store";
import { cn } from "@/utils/ui";
import { addMediaTime, type MediaTime } from "@/lib/wasm";
import type {
	TemplateDefinition,
	TemplateParamDefinition,
	TemplateParamValue,
	AspectRatio,
	TemplateAsset,
} from "@/lib/templates/types";
import { canvasSizeForAspectRatio } from "@/lib/canvas/sizes";
import type { MediaAsset } from "@/lib/media/types";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ColorPicker } from "@/components/ui/color-picker";
import { NumberField } from "@/components/ui/number-field";
import { Switch } from "@/components/ui/switch";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HugeiconsIcon } from "@hugeicons/react";
import { ArrowLeft02Icon } from "@hugeicons/core-free-icons";
import { MoreHorizontal, Download, Upload, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { getT, useT } from "@/lib/i18n";
import { exportTemplate } from "@/services/template/template-export";
import {
	importTemplate,
	openFileDialog,
} from "@/services/template/template-import";
import { checkMediaAdmission } from "@/lib/media/media-admission";
import {
	useMediaAdmissionStore,
	type MediaRejectionItem,
} from "@/stores/media-admission-store";
import { storageService } from "@/services/storage/service";
import {
	generateImageThumbnail,
	getMediaDuration,
} from "@/lib/media/processing";
import { probeVideoFile } from "@/lib/media/mediabunny";
import { registerVideoPosterBackgroundTask } from "@/lib/media/video-poster";
import { generateUUID } from "@/utils/id";
import {
	isMissingTemplateThumbnail,
	pickTemplateClipVideo,
	pickPrimaryVideoAsset,
	previewWindowStartSec,
	PREVIEW_WINDOW_SEC,
	resolveTemplatePreviewVideo,
	type TemplatePreviewVideo,
} from "@/lib/templates/preview-source";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import {
	useThumbnailStrip,
	useThumbnailVisibility,
} from "@/hooks/use-thumbnail-strip";
import type { ThumbnailStrip } from "@/services/thumbnail-cache/types";
import {
	resolveTemplateAssetBlob,
	resolveTemplateVideoSamplingAsset,
} from "@/lib/templates/asset-source";
import { saveUserTemplate } from "@/lib/templates/user-template-db";
import { remapTemplateMediaIds } from "@/lib/templates/remap-media-ids";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import { buildScene } from "@/services/renderer/scene-builder";
import { Canvas2dPreviewCompositor } from "@/services/renderer/canvas2d-preview-compositor";

type SourceFilter = "all" | "builtin" | "user";

export function TemplatesView() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const {
		activeCategory,
		setCategory,
		searchQuery,
		setSearch,
		selectedTemplateId,
		selectTemplate,
		previewParams,
	} = useTemplateStore();

	const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
	// refreshKey bumps on import/delete so the un-memoized list/category
	// computations below re-read the store on the next render.
	const [, setRefreshKey] = useState(0);

	let templates = editor.templates.listTemplates(
		(activeCategory !== "all" || searchQuery.trim()
			? {
					...(activeCategory !== "all" && { category: activeCategory }),
					...(searchQuery.trim() && { search: searchQuery.trim() }),
				}
			: undefined) as Parameters<typeof editor.templates.listTemplates>[0],
	);
	if (sourceFilter === "builtin") {
		templates = templates.filter((t) => t.source === "builtin");
	} else if (sourceFilter === "user") {
		templates = templates.filter((t) => t.source === "community");
	}

	const categories = [
		...new Set(editor.templates.listTemplates().map((t) => t.category)),
	];

	const selectedTemplate = useMemo(() => {
		if (!selectedTemplateId) return null;
		return editor.templates.getTemplate(selectedTemplateId);
	}, [editor.templates, selectedTemplateId]);

	const handleImport = useCallback(async () => {
		const file = await openFileDialog();
		if (!file) return;
		const result = await importTemplate(file);
		if (result.success && result.template) {
			editor.templates.store.register(result.template);
			await saveUserTemplate(result.template);
			setRefreshKey((k) => k + 1);
		}
	}, [editor.templates]);

	const handleDelete = useCallback(
		async (id: string) => {
			await editor.templates.deleteUserTemplate(id);
			setRefreshKey((k) => k + 1);
		},
		[editor.templates],
	);

	const handleExport = useCallback(async (template: TemplateDefinition) => {
		await exportTemplate(template);
	}, []);

	if (selectedTemplate) {
		return (
			<TemplateDetail
				template={selectedTemplate}
				previewParams={previewParams}
				onBack={() => selectTemplate(null)}
				onDelete={
					selectedTemplate.source === "community"
						? () => {
								handleDelete(selectedTemplate.id);
								selectTemplate(null);
							}
						: undefined
				}
				onExport={() => handleExport(selectedTemplate)}
			/>
		);
	}

	return (
		<PanelView
			title={t("assets.templates.title")}
			actions={
				<div className="flex items-center gap-1">
					<input
						type="text"
						placeholder={t("assets.templates.search_placeholder")}
						value={searchQuery}
						onChange={(e) => setSearch(e.target.value)}
						className="bg-accent border-border h-7 w-24 rounded-md border px-2 text-xs outline-none focus:border-primary"
					/>
					<Button
						variant="ghost"
						size="icon"
						className="h-7 w-7"
						title={t("assets.templates.import_title")}
						aria-label={t("assets.templates.import_title")}
						onClick={handleImport}
					>
						<Upload className="size-3.5" />
					</Button>
				</div>
			}
		>
			<div className="flex flex-col gap-2">
				{/* Source tabs */}
				<div className="flex gap-1">
					{(
						[
							["all", t("assets.templates.source_all")],
							["builtin", t("assets.templates.source_builtin")],
							["user", t("assets.templates.source_user")],
						] as [SourceFilter, string][]
					).map(([key, label]) => (
						<CategoryPill
							key={key}
							label={label}
							active={sourceFilter === key}
							onClick={() => setSourceFilter(key)}
						/>
					))}
				</div>

				{/* Category pills */}
				<div className="flex flex-wrap gap-1">
					<CategoryPill
						label={t("assets.templates.category_all")}
						active={activeCategory === "all"}
						onClick={() => setCategory("all")}
					/>
					{categories.map((cat) => (
						<CategoryPill
							key={cat}
							label={t(`assets.templates.categories.${cat}`)}
							active={activeCategory === cat}
							onClick={() => setCategory(activeCategory === cat ? "all" : cat)}
						/>
					))}
				</div>

				{templates.length > 0 ? (
					<TemplateGrid
						templates={templates}
						onSelect={selectTemplate}
						onDelete={handleDelete}
						onExport={handleExport}
					/>
				) : (
					<p className="text-muted-foreground py-6 text-center text-sm">
						{sourceFilter === "user"
							? t("assets.templates.empty_user")
							: t("assets.templates.empty")}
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

function TemplateGrid({
	templates,
	onSelect,
	onDelete,
	onExport,
}: {
	templates: TemplateDefinition[];
	onSelect: (id: string) => void;
	onDelete: (id: string) => void;
	onExport: (template: TemplateDefinition) => void;
}) {
	return (
		<div
			className="grid gap-2"
			style={{ gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))" }}
		>
			{templates.map((template) => (
				<TemplateCard
					key={template.id}
					template={template}
					onClick={() => onSelect(template.id)}
					onDelete={
						template.source === "community"
							? () => onDelete(template.id)
							: undefined
					}
					onExport={() => onExport(template)}
				/>
			))}
		</div>
	);
}

// ---------------------------------------------------------------------------
// Template hover preview
// ---------------------------------------------------------------------------

const PREVIEW_MAX_DIM = 240;
const PREVIEW_FPS = 24;
const PREVIEW_HOVER_DELAY_MS = 300;

function previewCanvasSize(
	ratio: AspectRatio,
	isPanorama: boolean,
): { width: number; height: number } {
	const full = isPanorama
		? { width: 1920, height: 960 }
		: aspectRatioToCanvasSize(ratio);
	const scale = Math.min(
		PREVIEW_MAX_DIM / full.width,
		PREVIEW_MAX_DIM / full.height,
	);
	return {
		width: Math.round(full.width * scale),
		height: Math.round(full.height * scale),
	};
}

function aspectRatioToCanvasSize(ratio: AspectRatio): {
	width: number;
	height: number;
} {
	return canvasSizeForAspectRatio(ratio);
}

type PreviewState = {
	renderer: CanvasRenderer;
	rootNode: ReturnType<typeof buildScene>;
	compositor: Canvas2dPreviewCompositor;
	/** Loop length in MediaTime ticks: min(scene duration, preview window). */
	windowTicks: number;
	animFrame: number;
	startTime: number;
};

function drawStripFrame({
	canvas,
	strip,
	timeSec,
}: {
	canvas: HTMLCanvasElement;
	strip: ThumbnailStrip;
	timeSec: number;
}): boolean {
	if (
		!strip.atlas ||
		strip.atlas.width <= 0 ||
		strip.atlas.height <= 0 ||
		strip.sampledCount === 0
	)
		return false;
	const { frameCount, frameWidthPx, sourceDurationSec } = strip.plan;
	const frameHeightPx = strip.atlas.height;
	const target =
		sourceDurationSec > 0
			? Math.floor(
					((((timeSec % sourceDurationSec) + sourceDurationSec) %
						sourceDurationSec) /
						sourceDurationSec) *
						frameCount,
				)
			: 0;
	let index = -1;
	for (let distance = 0; distance < frameCount; distance++) {
		const candidate = (target + distance) % frameCount;
		if (strip.sampledMask[candidate]) {
			index = candidate;
			break;
		}
	}
	if (index < 0) return false;
	const context = canvas.getContext("2d");
	if (!context) return false;
	context.clearRect(0, 0, canvas.width, canvas.height);
	context.drawImage(
		strip.atlas,
		index * frameWidthPx,
		0,
		frameWidthPx,
		frameHeightPx,
		0,
		0,
		canvas.width,
		canvas.height,
	);
	return true;
}

function useTemplatePreview(
	template: TemplateDefinition,
	videoAsset: MediaAsset | null,
	sampleVisible: boolean,
) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const videoRef = useRef<HTMLVideoElement>(null);
	const panoramaVideoAsset = pickPrimaryVideoAsset({ template });
	const source = videoAsset ?? panoramaVideoAsset;
	const panoramaAsset =
		source &&
		(source.panoramic?.needsStitching ||
			source.panoramic?.projection === "fisheye" ||
			/\.(insv|osv|360|rimv)$/i.test(source.name))
			? source
			: null;
	const videoStrip = useThumbnailStrip({
		asset: videoAsset,
		visible: sampleVisible,
	});
	const videoStripRef = useRef(videoStrip);
	videoStripRef.current = videoStrip;
	const panoramaAnimFrameRef = useRef<number | null>(null);
	const panoramaStartSec = panoramaVideoAsset
		? previewWindowStartSec({ template, asset: panoramaVideoAsset })
		: 0;
	const previewRef = useRef<PreviewState | null>(null);
	const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const startSeqRef = useRef(0);
	const [previewing, setPreviewing] = useState(false);
	const [videoPreview, setVideoPreview] = useState<TemplatePreviewVideo | null>(
		null,
	);

	const { width: pvW, height: pvH } = useMemo(
		() => previewCanvasSize(template.aspectRatio, panoramaAsset !== null),
		[template.aspectRatio, panoramaAsset],
	);

	const stop = useCallback(() => {
		if (hoverTimerRef.current) {
			clearTimeout(hoverTimerRef.current);
			hoverTimerRef.current = null;
		}
		if (previewRef.current) {
			cancelAnimationFrame(previewRef.current.animFrame);
			previewRef.current.renderer.dispose();
			previewRef.current.compositor.dispose();
			previewRef.current = null;
		}
		if (panoramaAnimFrameRef.current !== null) {
			cancelAnimationFrame(panoramaAnimFrameRef.current);
			panoramaAnimFrameRef.current = null;
		}
		startSeqRef.current += 1;
		const video = videoRef.current;
		if (video) {
			video.pause();
			video.removeAttribute("src");
			video.load();
		}
		setVideoPreview(null);
		setPreviewing(false);
	}, []);
	useEffect(() => {
		if (previewing || !videoStrip || !canvasRef.current) return;
		drawStripFrame({
			canvas: canvasRef.current,
			strip: videoStrip,
			timeSec: panoramaStartSec,
		});
	}, [videoStrip, panoramaStartSec, previewing]);

	const panoramaMediaId = panoramaAsset?.id ?? null;
	const panoramaReady = (videoStrip?.sampledCount ?? 0) > 0;
	useEffect(() => {
		if (!previewing || !panoramaMediaId || !panoramaReady) return;
		const seq = startSeqRef.current;
		const startedAt = performance.now();
		const animate = (now: number) => {
			if (startSeqRef.current !== seq) return;
			const strip = videoStripRef.current;
			const canvas = canvasRef.current;
			if (strip && canvas)
				drawStripFrame({
					canvas,
					strip,
					timeSec: panoramaStartSec + (now - startedAt) / 1000,
				});
			panoramaAnimFrameRef.current = requestAnimationFrame(animate);
		};
		panoramaAnimFrameRef.current = requestAnimationFrame(animate);
		return () => {
			if (panoramaAnimFrameRef.current !== null)
				cancelAnimationFrame(panoramaAnimFrameRef.current);
			panoramaAnimFrameRef.current = null;
		};
	}, [previewing, panoramaMediaId, panoramaReady, panoramaStartSec]);

	/**
	 * Text-animation loop over the shared preview window. Identical to the
	 * video path's contract: loop back to 0 after PREVIEW_WINDOW_SEC.
	 */
	const startTextLoop = useCallback(() => {
		const fullSize = aspectRatioToCanvasSize(template.aspectRatio);
		const scale = pvW / fullSize.width;

		try {
			const renderer = new CanvasRenderer({
				width: pvW,
				height: pvH,
				fps: { numerator: 30, denominator: 1 },
			});
			renderer.positionScale = scale;

			const rootNode = buildScene({
				canvasSize: { width: pvW, height: pvH },
				tracks: template.scene.tracks,
				mediaAssets: [],
				duration: template.duration,
				background: { type: "color", color: "#000000" },
				isPreview: true,
			});

			const windowTicks = Math.min(
				template.duration,
				PREVIEW_WINDOW_SEC * 120_000,
			);
			const state: PreviewState = {
				renderer,
				rootNode,
				compositor: new Canvas2dPreviewCompositor(),
				windowTicks,
				animFrame: 0,
				startTime: performance.now(),
			};
			previewRef.current = state;
			setPreviewing(true);

			const interval = 1000 / PREVIEW_FPS;
			let lastRender = 0;

			const animate = async (now: number) => {
				if (previewRef.current !== state) return;

				if (now - lastRender >= interval) {
					lastRender = now;
					const elapsed = now - state.startTime;
					const timeTicks =
						Math.floor((elapsed / 1000) * 120_000) % state.windowTicks;

					try {
						const prepared = await renderer.prepareAsync({
							node: state.rootNode,
							time: timeTicks,
							canvas2d: true,
						});
						try {
							if (previewRef.current !== state) return;
							const context = canvasRef.current?.getContext("2d");
							if (context) {
								const result = state.compositor.render({
									...prepared,
									context,
								});
								for (const diagnostic of result.diagnostics)
									console.warn(`[template] ${diagnostic.message}`);
							}
						} finally {
							prepared.release();
						}
					} catch (error) {
						if (previewRef.current === state)
							console.warn("Template preview failed", error);
					}
				}

				if (previewRef.current !== state) return;
				state.animFrame = requestAnimationFrame(animate);
			};

			state.animFrame = requestAnimationFrame(animate);
		} catch {
			// buildScene / renderer init can fail for some templates
		}
	}, [template, pvW, pvH]);

	/**
	 * Video path: primary packaged video asset plays under the (still
	 * running) text-animation canvas. Loop window is [trimStart,
	 * trimStart + PREVIEW_WINDOW_SEC) for long sources; short sources loop
	 * naturally via the `loop` attribute.
	 */
	const startVideo = useCallback(
		(seq: number, preview: TemplatePreviewVideo) => {
			setVideoPreview(preview);
			setPreviewing(true);

			// The <video> element mounts on the next commit; wait for it.
			requestAnimationFrame(() => {
				if (startSeqRef.current !== seq) return;
				const video = videoRef.current;
				if (!video) {
					startTextLoop();
					return;
				}

				const startSec = preview.windowStartSec;
				const windowEnd = startSec + PREVIEW_WINDOW_SEC;
				video.muted = true;
				video.loop = true;

				const onLoaded = () => {
					if (startSeqRef.current !== seq) return cleanup();
					if (Number.isFinite(video.duration) && video.duration > windowEnd) {
						video.currentTime = startSec;
					}
					video.play().catch(() => {
						// Autoplay policy or decode failure — fall back to the
						// text-animation loop instead of a frozen card.
						setVideoPreview(null);
						startTextLoop();
					});
				};
				const onTimeUpdate = () => {
					if (startSeqRef.current !== seq) return cleanup();
					if (
						Number.isFinite(video.duration) &&
						video.duration > windowEnd &&
						video.currentTime >= windowEnd
					) {
						video.currentTime = startSec;
					}
				};
				const onError = () => {
					if (startSeqRef.current !== seq) return;
					setVideoPreview(null);
					startTextLoop();
				};
				const cleanup = () => {
					video.removeEventListener("loadedmetadata", onLoaded);
				};

				video.addEventListener("loadedmetadata", onLoaded);
				video.addEventListener("timeupdate", onTimeUpdate);
				video.addEventListener("error", onError);
				video.src = preview.url;
			});
		},
		[startTextLoop],
	);

	const start = useCallback(() => {
		if (
			previewRef.current ||
			previewing ||
			videoPreview ||
			panoramaAnimFrameRef.current !== null
		)
			return;
		const seq = ++startSeqRef.current;
		if (panoramaMediaId) {
			setVideoPreview(null);
			setPreviewing(true);
			return;
		}

		resolveTemplatePreviewVideo({
			template,
			loadMediaAsset: (projectId, id) =>
				storageService.loadMediaAsset({ projectId, id }),
		})
			.then((preview) => {
				if (startSeqRef.current !== seq) return;
				if (preview) {
					startVideo(seq, preview);
				} else {
					startTextLoop();
				}
			})
			.catch(() => {
				if (startSeqRef.current === seq) startTextLoop();
			});
	}, [
		template,
		videoPreview,
		previewing,
		panoramaMediaId,
		startTextLoop,
		startVideo,
	]);

	const onEnter = useCallback(() => {
		hoverTimerRef.current = setTimeout(start, PREVIEW_HOVER_DELAY_MS);
	}, [start]);

	const onLeave = useCallback(() => {
		stop();
	}, [stop]);

	useEffect(() => stop, [stop]);

	// remove listeners on unmount — they live on the video element which
	// unmounts with videoPreview, so nothing further is needed here.

	return {
		canvasRef,
		videoRef,
		videoPreview,
		strip: videoStrip,
		panorama: panoramaAsset !== null,
		previewing,
		pvW,
		pvH,
		onEnter,
		onLeave,
	};
}

// ---------------------------------------------------------------------------

const packagedVideoSources = new WeakMap<TemplateAsset, WeakRef<MediaAsset>>();
function useTemplateVideoAsset(
	template: TemplateDefinition,
	mediaAssets: readonly MediaAsset[],
	enabled: boolean,
): MediaAsset | null {
	const packagedAsset = useMemo(
		() => pickPrimaryVideoAsset({ template }),
		[template],
	);
	const [loaded, setLoaded] = useState<{
		definition: TemplateAsset;
		asset: MediaAsset;
	} | null>(null);
	const current = useMemo(() => {
		if (!packagedAsset)
			return (
				pickTemplateClipVideo({ scene: template.scene, mediaAssets })?.asset ??
				null
			);
		const asset = mediaAssets.find(
			(candidate) => candidate.id === packagedAsset.id,
		);
		return asset
			? {
					...asset,
					panoramic: asset.panoramic ?? packagedAsset.panoramic,
					gyro: asset.gyro ?? packagedAsset.gyro,
				}
			: null;
	}, [mediaAssets, packagedAsset, template.scene]);

	useEffect(() => {
		if (!enabled || !packagedAsset || current) {
			setLoaded(null);
			return;
		}
		const cached = packagedVideoSources.get(packagedAsset)?.deref();
		if (cached) {
			setLoaded({ definition: packagedAsset, asset: cached });
			return;
		}
		const controller = new AbortController();
		void resolveTemplateVideoSamplingAsset({
			asset: packagedAsset,
			loadMediaAsset: (projectId, id) =>
				storageService.loadMediaAsset({ projectId, id }),
			signal: controller.signal,
		})
			.then((asset) => {
				if (!asset || controller.signal.aborted) return;
				packagedVideoSources.set(packagedAsset, new WeakRef(asset));
				setLoaded({ definition: packagedAsset, asset });
			})
			.catch((error) => {
				if (!controller.signal.aborted)
					console.warn("Template video source unavailable", error);
			});
		return () => controller.abort();
	}, [current, enabled, packagedAsset]);

	return (
		current ??
		(enabled && loaded?.definition === packagedAsset ? loaded.asset : null)
	);
}

function TemplateCard({
	template,
	onClick,
	onDelete,
	onExport,
}: {
	template: TemplateDefinition;
	onClick: () => void;
	onDelete?: () => void;
	onExport: () => void;
}) {
	const t = useT("editor.panels");
	const visibilityRef = useRef<HTMLDivElement>(null);
	const mediaAssets = useEditor((editor) => editor.media.getAssets());
	const [hovered, setHovered] = useState(false);
	const visible = useThumbnailVisibility(visibilityRef);
	const missingPoster = isMissingTemplateThumbnail(template.thumbnail);
	const sampleVisible = visible && (missingPoster || hovered);
	const videoAsset = useTemplateVideoAsset(
		template,
		mediaAssets,
		sampleVisible,
	);
	const {
		canvasRef,
		videoRef,
		videoPreview,
		strip: videoStrip,
		panorama,
		previewing,
		pvW,
		pvH,
		onEnter,
		onLeave,
	} = useTemplatePreview(template, videoAsset, sampleVisible);

	const handleMouseEnter = useCallback(() => {
		setHovered(true);
		onEnter();
	}, [onEnter]);

	const handleMouseLeave = useCallback(() => {
		setHovered(false);
		onLeave();
	}, [onLeave]);

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: hover-preview affordance only; the inner button owns click and keyboard interaction.
		<div
			className="group relative flex flex-col gap-1 rounded-md overflow-hidden text-left hover:bg-accent transition-colors"
			ref={visibilityRef}
			onMouseEnter={handleMouseEnter}
			onMouseLeave={handleMouseLeave}
		>
			<button
				type="button"
				onClick={onClick}
				className="flex flex-col gap-1 cursor-pointer w-full"
			>
				<div className="relative w-full aspect-video rounded-md overflow-hidden bg-muted">
					<Image
						src={template.thumbnail || "/effects/template_thumb.webp"}
						alt={template.name}
						fill
						unoptimized
						sizes="240px"
						className={cn(
							"size-full object-cover transition-transform duration-300",
							hovered && !previewing && "scale-110",
						)}
					/>
					{videoPreview && !panorama && (
						<video
							ref={videoRef}
							muted
							loop
							playsInline
							preload="metadata"
							className="absolute inset-0 size-full object-contain"
						/>
					)}
					{(previewing ||
						(missingPoster && (videoStrip?.sampledCount ?? 0) > 0)) && (
						<canvas
							ref={canvasRef}
							width={pvW}
							height={pvH}
							className={cn(
								"absolute inset-0 size-full object-contain",
								videoPreview && !panorama && "hidden",
							)}
						/>
					)}
					<div className="absolute bottom-0.5 right-0.5 bg-black/70 px-1 rounded text-[10px] text-white">
						{formatDuration(template.duration)}
					</div>
					{template.source === "community" && (
						<div className="absolute top-0.5 left-0.5 bg-primary/80 px-1 rounded text-[10px] text-primary-foreground">
							{t("assets.templates.badge_my")}
						</div>
					)}
				</div>
				<div className="px-1 pb-1">
					<span className="text-xs font-medium leading-tight line-clamp-2">
						{template.name}
					</span>
					<span className="text-[10px] text-muted-foreground">
						{t(`assets.templates.categories.${template.category}`)}
					</span>
				</div>
			</button>

			<div className="absolute top-0.5 right-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							aria-label={t("assets.templates.more_actions")}
							title={t("assets.templates.more_actions")}
							className="size-5 flex items-center justify-center rounded bg-black/60 text-white hover:bg-black/80"
							onClick={(e) => e.stopPropagation()}
						>
							<MoreHorizontal className="size-3" />
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-36">
						<DropdownMenuItem
							onClick={(e) => {
								e.stopPropagation();
								onExport();
							}}
						>
							<Download className="size-3.5 mr-2" />
							{t("assets.templates.export")}
						</DropdownMenuItem>
						{onDelete && (
							<DropdownMenuItem
								onClick={(e) => {
									e.stopPropagation();
									onDelete();
								}}
								className="text-destructive"
							>
								<Trash2 className="size-3.5 mr-2" />
								{t("assets.templates.delete")}
							</DropdownMenuItem>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
		</div>
	);
}

function TemplateDetail({
	template,
	previewParams,
	onBack,
	onDelete,
	onExport,
}: {
	template: TemplateDefinition;
	previewParams: Record<string, TemplateParamValue>;
	onBack: () => void;
	onDelete?: () => void;
	onExport: () => void;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const visibilityRef = useRef<HTMLDivElement>(null);
	const visible = useThumbnailVisibility(visibilityRef);
	const missingPoster = isMissingTemplateThumbnail(template.thumbnail);
	const videoAsset = useTemplateVideoAsset(
		template,
		mediaAssets,
		visible && missingPoster,
	);
	const videoStrip = useThumbnailStrip({
		asset: missingPoster ? videoAsset : null,
		visible,
	});
	const posterCanvasRef = useRef<HTMLCanvasElement>(null);
	const { setPreviewParam } = useTemplateStore();
	useEffect(() => {
		if (!videoStrip || !posterCanvasRef.current) return;
		const video = pickPrimaryVideoAsset({ template });
		drawStripFrame({
			canvas: posterCanvasRef.current,
			strip: videoStrip,
			timeSec: video ? previewWindowStartSec({ template, asset: video }) : 0,
		});
	}, [videoStrip, template]);

	const handleInsertScene = useCallback(async () => {
		const project = editor.project.getActive();
		if (!project) return;
		const tpl = editor.templates.getTemplate(template.id);
		if (!tpl) return;

		const scene = editor.templates.insertTemplateScene(
			template.id,
			previewParams,
		);
		if (!scene) return;

		// Import media and remap ids BEFORE the session-authoritative insert so
		// the scene reaches the headless session once, with its final payload.
		// Inserting first and mutating later desyncs the worker document and
		// stalls preview rendering with "scene not found".
		const idMap = await importTemplateAssets(editor, tpl, project);
		if (idMap.size > 0) remapTemplateMediaIds(scene, idMap);

		await editor.scenes.insertScene({ scene });
	}, [editor, template.id, previewParams]);

	const handleInsertClip = useCallback(async () => {
		const activeScene = editor.scenes.getActiveSceneOrNull();
		if (!activeScene) return;

		const mainTrack = activeScene.tracks.main;
		const lastElement = mainTrack.elements[mainTrack.elements.length - 1];
		const insertTime = lastElement
			? addMediaTime({ a: lastElement.startTime, b: lastElement.duration })
			: (0 as MediaTime);

		const clip = editor.templates.insertTemplateClip(
			template.id,
			mainTrack.id,
			insertTime,
			previewParams,
		);
		if (!clip) return;

		const project = editor.project.getActive();
		if (project) {
			const idMap = await importTemplateAssets(
				editor,
				editor.templates.getTemplate(template.id),
				project,
			);
			if (idMap.size > 0) remapTemplateMediaIds(clip.templateScene, idMap);
		}

		await editor.timeline.insertElement({
			element: clip,
			placement: { mode: "explicit", trackId: mainTrack.id },
		});
	}, [editor, template.id, previewParams]);

	return (
		<PanelView
			title={template.name}
			actions={
				<div className="flex items-center gap-1">
					<Button
						variant="ghost"
						size="icon"
						className="h-7 w-7"
						aria-label={t("assets.templates.back")}
						title={t("assets.templates.back")}
						onClick={onBack}
					>
						<HugeiconsIcon icon={ArrowLeft02Icon} />
					</Button>
				</div>
			}
		>
			<div className="flex flex-col gap-3">
				<div
					ref={visibilityRef}
					className="relative w-full aspect-video rounded-md overflow-hidden bg-muted"
				>
					<Image
						src={template.thumbnail || "/effects/template_thumb.webp"}
						alt={template.name}
						fill
						unoptimized
						sizes="360px"
						className="size-full object-cover"
					/>
					{missingPoster &&
						videoStrip?.atlas &&
						videoStrip.sampledCount > 0 && (
							<canvas
								ref={posterCanvasRef}
								width={videoStrip.plan.frameWidthPx}
								height={videoStrip.atlas.height}
								className="absolute inset-0 size-full object-cover"
							/>
						)}
				</div>

				<div className="flex flex-wrap gap-1.5">
					<MetadataBadge
						label={t(`assets.templates.categories.${template.category}`)}
					/>
					<MetadataBadge label={template.aspectRatio} />
					<MetadataBadge label={formatDuration(template.duration)} />
					{template.level !== "template" && (
						<MetadataBadge label={template.level} />
					)}
					{template.source === "community" && (
						<MetadataBadge label={t("assets.templates.badge_user")} />
					)}
				</div>

				{template.description && (
					<p className="text-xs text-muted-foreground">
						{template.description}
					</p>
				)}

				{template.params.length > 0 && (
					<ParamEditor
						params={template.params}
						values={previewParams}
						onChange={setPreviewParam}
					/>
				)}

				<div className="flex flex-col gap-1.5 pb-2">
					<Button
						variant="secondary"
						size="sm"
						className="w-full"
						onClick={handleInsertScene}
					>
						{t("assets.templates.insert_as_scene")}
					</Button>
					<Button
						variant="secondary"
						size="sm"
						className="w-full"
						onClick={handleInsertClip}
					>
						{t("assets.templates.insert_as_clip")}
					</Button>
					<div className="flex gap-1.5">
						<Button
							variant="outline"
							size="sm"
							className="flex-1 gap-1"
							onClick={onExport}
						>
							<Download className="size-3" />
							{t("assets.templates.export")}
						</Button>
						{onDelete && (
							<Button
								variant="outline"
								size="sm"
								className="flex-1 gap-1 text-destructive hover:text-destructive"
								onClick={onDelete}
							>
								<Trash2 className="size-3" />
								{t("assets.templates.delete")}
							</Button>
						)}
					</div>
				</div>
			</div>
		</PanelView>
	);
}

function MetadataBadge({ label }: { label: string }) {
	return (
		<span className="bg-accent text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
			{label}
		</span>
	);
}

// ---------------------------------------------------------------------------
// Param Editor
// ---------------------------------------------------------------------------

function ParamEditor({
	params,
	values,
	onChange,
}: {
	params: TemplateParamDefinition[];
	values: Record<string, TemplateParamValue>;
	onChange: (key: string, value: TemplateParamValue) => void;
}) {
	const t = useT("editor.panels");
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
		<div className="flex flex-col gap-2">
			<span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
				{t("assets.templates.parameters")}
			</span>
			{[...groups.entries()].map(([groupName, groupParams]) => (
				<div key={groupName} className="flex flex-col gap-2">
					{groupName && (
						<span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mt-1">
							{groupName}
						</span>
					)}
					{groupParams.map((param) => (
						<ParamField
							key={param.key}
							param={param}
							value={values[param.key] ?? param.default}
							onChange={(value) => onChange(param.key, value)}
						/>
					))}
				</div>
			))}
		</div>
	);
}

function ParamField({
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
			{param.description && (
				<span className="text-[10px] text-muted-foreground -mt-0.5">
					{param.description}
				</span>
			)}
			<ParamControl param={param} value={value} onChange={onChange} />
		</div>
	);
}

function ParamControl({
	param,
	value,
	onChange,
}: {
	param: TemplateParamDefinition;
	value: TemplateParamValue;
	onChange: (value: TemplateParamValue) => void;
}) {
	const t = useT("editor.panels");
	switch (param.type) {
		case "text":
			return (
				<Input
					type="text"
					size="sm"
					value={String(value)}
					placeholder={param.placeholder}
					onChange={(e) => onChange(e.target.value)}
				/>
			);

		case "number":
		case "duration":
			return (
				<NumberField
					value={Number(value)}
					min={param.min}
					max={param.max}
					step={param.step ?? 1}
					onChange={(e) => {
						const parsed = Number.parseFloat(e.target.value);
						if (!Number.isNaN(parsed)) onChange(parsed);
					}}
					suffix={param.type === "duration" ? "s" : undefined}
				/>
			);

		case "color":
			return (
				<ColorPicker value={String(value)} onChange={(v) => onChange(v)} />
			);

		case "boolean":
			return (
				<Switch
					checked={Boolean(value)}
					onCheckedChange={(checked) => onChange(checked)}
				/>
			);

		case "select":
			return (
				<Select value={String(value)} onValueChange={(v) => onChange(v)}>
					<SelectTrigger className="h-7 text-xs">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{param.options?.map((opt) => (
							<SelectItem key={opt.value} value={opt.value}>
								{opt.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			);

		case "font":
			return (
				<Input
					type="text"
					size="sm"
					value={String(value)}
					placeholder={
						param.placeholder ?? t("assets.templates.font_name_placeholder")
					}
					onChange={(e) => onChange(e.target.value)}
				/>
			);

		case "image":
		case "video":
			return (
				<Input
					type="text"
					size="sm"
					value={String(value)}
					placeholder={
						param.placeholder ??
						t(
							param.type === "image"
								? "assets.templates.image_url_placeholder"
								: "assets.templates.video_url_placeholder",
						)
					}
					onChange={(e) => onChange(e.target.value)}
				/>
			);

		default:
			return (
				<Input
					type="text"
					size="sm"
					value={String(value)}
					onChange={(e) => onChange(e.target.value)}
				/>
			);
	}
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function formatDuration(ticks: number): string {
	const seconds = ticks / 120000;
	const m = Math.floor(seconds / 60);
	const s = Math.floor(seconds % 60);
	return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Import a template's packaged media into the project and return the
 * old→new mediaId mapping. Unresolvable assets (dead url + origin gone) are
 * reported once after the loop; the scene keeps its original mediaId, which
 * renders as missing media rather than disappearing silently.
 */
async function importTemplateAssets(
	editor: EditorCore,
	template: TemplateDefinition | null,
	project: { metadata: { id: string } },
): Promise<Map<string, string>> {
	const idMap = new Map<string, string>();
	if (!template) return idMap;

	const loadMediaAsset = (projectId: string, id: string) =>
		storageService.loadMediaAsset({ projectId, id });

	const mediaAssets = template.assets.filter(
		(asset): asset is TemplateAsset & { type: "image" | "video" | "audio" } =>
			asset.type === "image" ||
			asset.type === "video" ||
			asset.type === "audio",
	);

	const missing: string[] = [];
	const rejections: MediaRejectionItem[] = [];
	for (const asset of mediaAssets) {
		if (asset.placeholder) continue;

		try {
			const blob = await resolveTemplateAssetBlob({
				asset,
				loadMediaAsset,
			});
			if (!blob) {
				missing.push(asset.name);
				continue;
			}
			const file = new File([blob], asset.name, {
				type: asset.mimeType || blob.type || "application/octet-stream",
			});
			const source = { kind: "file", file } as const;
			const admission = await checkMediaAdmission(source);
			if (!admission.admitted) {
				if (admission.rejection) {
					rejections.push(admission.rejection);
				}
				continue;
			}
			const url = URL.createObjectURL(blob);

			// Probe only metadata before registration; the decorative video poster is deferred.
			let thumbnailUrl: string | undefined;
			let duration: number | undefined;
			let width: number | undefined;
			let height: number | undefined;
			let fps: number | undefined;
			let hasAudio: boolean | undefined;
			let rotation: number | undefined;
			try {
				if (asset.type === "image") {
					const probed = await generateImageThumbnail({ imageFile: file });
					thumbnailUrl = probed.thumbnailUrl;
					width = probed.width;
					height = probed.height;
				} else if (asset.type === "video") {
					const probed = await probeVideoFile({ source });
					duration = probed.duration;
					width = probed.width;
					height = probed.height;
					fps = Number.isFinite(probed.fps)
						? Math.round(probed.fps)
						: undefined;
					hasAudio = probed.hasAudio;
					rotation = probed.rotation || undefined;
				} else if (asset.type === "audio") {
					duration = await getMediaDuration({ file });
				}
			} catch {
				// Cosmetic metadata only — import the bytes regardless; the
				// asset stays usable, just without a filmstrip preview.
			}

			const pluginMetadata: Record<string, unknown> = {};
			if (asset.type === "video") {
				const contributions = await injectionDispatcher.dispatchAsync(
					"media.probe",
					{
						id: asset.id,
						source,
						width: width ?? 0,
						height: height ?? 0,
						duration: duration ?? 0,
						mediaType: "video",
					},
				);
				Object.assign(pluginMetadata, ...contributions);
				if (asset.panoramic) pluginMetadata.panoramic = asset.panoramic;
				if (asset.gyro) pluginMetadata.gyro = asset.gyro;
			}

			const importedAsset: MediaAsset = {
				id: generateUUID(),
				name: asset.name,
				type: asset.type,
				source,
				size: file.size,
				lastModified: file.lastModified,
				url,
				thumbnailUrl,
				duration,
				width,
				height,
				fps,
				hasAudio,
				rotation,
				...pluginMetadata,
			};
			if (asset.type === "video")
				registerVideoPosterBackgroundTask({ asset: importedAsset });
			const added = await editor.media.addMediaAsset({
				projectId: project.metadata.id,
				asset: importedAsset,
			});
			if (added) idMap.set(asset.id, added.id);
		} catch {
			missing.push(asset.name);
		}
	}

	// ponytail: aggregate template rejections into a single batch
	if (rejections.length > 0) {
		useMediaAdmissionStore.getState().showRejections(rejections);
	}

	if (missing.length > 0) {
		toast.warning(
			getT()("editor.panels.assets.templates.media_missing", {
				media: missing.join(", "),
			}),
		);
	}

	return idMap;
}
