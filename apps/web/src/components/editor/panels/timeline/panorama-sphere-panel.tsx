"use client";

import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePanoramaCameraControls } from "@/components/editor/panels/preview/panorama-handles";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import type { MediaAsset } from "@/lib/media/types";
import {
	getPanoramaSphereSize,
	PANORAMA_SPHERE_INSPECTOR,
} from "@/services/renderer/panorama-sphere-frame";

type PreviewStatus = "out_of_range" | "missing" | "source-unavailable" | "busy";

const STAGE_PADDING_PX = 8;
const DEFAULT_SPHERE_SIZE = 160;
const MIN_SPHERE_SIZE = 48;
const MAX_SPHERE_SIZE = 384;
const MAX_ROW_WIDTH_RATIO = 0.35;

// Match the projected sphere silhouette even when the bitmap arrives opaque.
const sphereRadius =
	50 /
	(Math.tan((PANORAMA_SPHERE_INSPECTOR.verticalFov * Math.PI) / 360) *
		Math.sqrt(PANORAMA_SPHERE_INSPECTOR.distance ** 2 - 1));

export function computeDockedPanoramaSphereLayout({
	rowWidth,
	rowHeight,
	headerHeight,
}: {
	rowWidth: number;
	rowHeight: number;
	headerHeight: number;
}): { panelWidth: number; sphereSize: number } {
	if (rowWidth <= 0 || rowHeight <= 0) {
		return {
			panelWidth: DEFAULT_SPHERE_SIZE + STAGE_PADDING_PX,
			sphereSize: DEFAULT_SPHERE_SIZE,
		};
	}
	const availableStageHeight = Math.max(
		MIN_SPHERE_SIZE,
		Math.floor(rowHeight - headerHeight - STAGE_PADDING_PX),
	);
	const maxStageWidth = Math.max(
		MIN_SPHERE_SIZE,
		Math.min(
			MAX_SPHERE_SIZE,
			Math.floor(rowWidth * MAX_ROW_WIDTH_RATIO) - STAGE_PADDING_PX,
		),
	);
	const sphereSize = Math.max(
		MIN_SPHERE_SIZE,
		Math.min(availableStageHeight, maxStageWidth),
	);
	return {
		panelWidth: sphereSize + STAGE_PADDING_PX,
		sphereSize,
	};
}

export function PanoramaSpherePanel({
	trackId,
	elementId,
	mediaAsset,
}: {
	trackId: string;
	elementId: string;
	mediaAsset: MediaAsset;
}) {
	const editor = useEditor();
	const t = useT("editor.panels");
	const preview = editor.renderer.panoramaSphere;
	const controls = usePanoramaCameraControls();
	const { zoom, cancelSurface } = controls;

	const asideRef = useRef<HTMLElement>(null);
	const headerRef = useRef<HTMLDivElement>(null);
	const stageRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const pointersRef = useRef(new Map<number, { x: number; y: number }>());
	const didPinch = useRef(false);
	const [status, setStatus] = useState<PreviewStatus>();
	const [layout, setLayout] = useState(() => ({
		panelWidth: DEFAULT_SPHERE_SIZE + STAGE_PADDING_PX,
		sphereSize: DEFAULT_SPHERE_SIZE,
	}));

	useEffect(() => {
		const aside = asideRef.current;
		const row = aside?.parentElement;
		const header = headerRef.current;
		if (!aside || !row || !header) return;

		const syncLayout = () => {
			const next = computeDockedPanoramaSphereLayout({
				rowWidth: row.clientWidth,
				rowHeight: row.clientHeight,
				headerHeight: header.offsetHeight,
			});
			setLayout((current) =>
				current.panelWidth === next.panelWidth &&
				current.sphereSize === next.sphereSize
					? current
					: next,
			);
		};

		syncLayout();
		const observer =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver(() => syncLayout())
				: null;
		observer?.observe(row);
		observer?.observe(header);
		window.addEventListener("resize", syncLayout);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", syncLayout);
		};
	}, []);

	useEffect(() => {
		void layout.sphereSize;
		preview.requestRefresh();
		editor.renderer.invalidate();
	}, [editor, layout.sphereSize, preview]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas || !canvas.isConnected) return;
		const projectId = editor.project.getActiveOrNull()?.metadata.id;
		const sceneId = editor.scenes.getActiveSceneOrNull()?.id;
		const unregister = preview.register(
			{ trackId, elementId, mediaId: mediaAsset.id },
			() => {
				if (
					document.visibilityState === "hidden" ||
					editor.project.getExportState().isExporting ||
					editor.renderer.isExporting ||
					editor.project.getActiveOrNull()?.metadata.id !== projectId
				)
					return null;
				const size = getPanoramaSphereSize(canvas, window.devicePixelRatio);
				if (!size) return null;
				const scene = editor.scenes.getActiveSceneOrNull();
				const tracks = editor.timeline.getPreviewTracks() ?? scene?.tracks;
				const track =
					tracks &&
					[tracks.main, ...tracks.overlay].find((item) => item.id === trackId);
				const clip = track?.elements.find(
					(element) => element.id === elementId,
				);
				const time = editor.playback.getCurrentTime();
				if (
					!clip ||
					scene?.id !== sceneId ||
					time < clip.startTime ||
					time >= clip.startTime + clip.duration
				) {
					setStatus(clip ? "out_of_range" : "missing");
					return null;
				}
				if (
					clip.type !== "video" ||
					clip.mediaId !== mediaAsset.id ||
					editor.media.getAssets().find((asset) => asset.id === mediaAsset.id)
						?.source !== mediaAsset.source
				) {
					setStatus("source-unavailable");
					return null;
				}
				return size;
			},
			(result) => {
				const context = canvas.getContext("2d");
				if (!result || !context) {
					setStatus("source-unavailable");
					return;
				}
				const size = getPanoramaSphereSize(canvas, window.devicePixelRatio);
				if (!size) return;
				if (canvas.width !== size.width) canvas.width = size.width;
				if (canvas.height !== size.height) canvas.height = size.height;
				context.clearRect(0, 0, size.width, size.height);
				context.drawImage(result.bitmap, 0, 0, size.width, size.height);
				setStatus(undefined);
			},
		);

		const reset = () => {
			preview.reset();
			setStatus("busy");
			editor.renderer.invalidate();
		};
		const unsubscribeSeek = editor.playback.onSeek(reset);
		const checkVisibility = () => {
			void preview.getRequest();
		};
		const unsubscribeProject = editor.project.subscribe(checkVisibility);
		document.addEventListener("visibilitychange", checkVisibility);
		editor.renderer.invalidate();
		return () => {
			unregister();
			cancelSurface("sphere");
			unsubscribeSeek();
			unsubscribeProject();
			document.removeEventListener("visibilitychange", checkVisibility);
			pointersRef.current.clear();
		};
	}, [
		editor,
		preview,
		cancelSurface,
		trackId,
		elementId,
		mediaAsset.id,
		mediaAsset.source,
	]);

	useEffect(() => {
		const canvas = canvasRef.current;
		const stage = stageRef.current;
		if (!canvas || !stage || !stage.isConnected) return;
		const wheel = (event: WheelEvent) => {
			event.preventDefault();
			preview.requestRefresh();
			const unit =
				event.deltaMode === 1
					? 16
					: event.deltaMode === 2
						? canvas.clientHeight
						: 1;
			zoom("sphere", event.deltaY * unit);
		};
		stage.addEventListener("wheel", wheel, { passive: false });
		return () => stage.removeEventListener("wheel", wheel);
	}, [preview, zoom]);

	const movePointer = (event: ReactPointerEvent<HTMLCanvasElement>) => {
		const pointers = pointersRef.current;
		const previous = pointers.get(event.pointerId);
		if (!previous) return;
		preview.requestRefresh();
		const previousPoints = [...pointers.values()];
		pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		const points = [...pointers.values()];
		if (points.length >= 2) {
			const previousSpan = Math.hypot(
				previousPoints[0].x - previousPoints[1].x,
				previousPoints[0].y - previousPoints[1].y,
			);
			const span = Math.hypot(
				points[0].x - points[1].x,
				points[0].y - points[1].y,
			);
			if (previousSpan > 0 && span > 0)
				zoom("sphere", 400 * Math.log(previousSpan / span), true);
		} else if (!didPinch.current) {
			controls.onPointerMove(event, "sphere");
		}
	};

	const endPointer = (
		event: ReactPointerEvent<HTMLCanvasElement>,
		cancelled = false,
	) => {
		const pointers = pointersRef.current;
		if (!pointers.delete(event.pointerId)) return;
		preview.requestRefresh();
		if (cancelled) cancelSurface("sphere");
		else if (!didPinch.current) controls.onPointerUp(event, "sphere");
		else if (pointers.size === 1) controls.finishZoom("sphere");
		if (event.currentTarget.hasPointerCapture(event.pointerId)) {
			event.currentTarget.releasePointerCapture(event.pointerId);
		}
		if (pointers.size === 0) didPinch.current = false;
	};

	const bannerKey =
		status === "out_of_range"
			? "outOfRange"
			: status === "source-unavailable"
				? "sourceUnavailable"
				: status;
	const hidePreview = status && status !== "busy";

	return (
		<aside
			ref={asideRef}
			className="flex shrink-0 flex-col overflow-hidden border-l"
			style={{ width: layout.panelWidth }}
			aria-label={t("mediaInspector.sphere")}
			data-testid="panorama-sphere-panel"
		>
			<div
				ref={headerRef}
				className="text-muted-foreground shrink-0 px-2 py-1 text-center text-[10px]"
			>
				<span className="block truncate">{t("mediaInspector.sphere")}</span>
			</div>
			<div
				ref={stageRef}
				className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-1"
			>
				<div
					className="relative shrink-0"
					style={{ width: layout.sphereSize, height: layout.sphereSize }}
				>
					<canvas
						ref={canvasRef}
						className={`block size-full touch-none cursor-grab active:cursor-grabbing ${hidePreview ? "opacity-0" : ""}`}
						style={{ clipPath: `circle(${sphereRadius}%)` }}
						aria-label={t("mediaInspector.canvas")}
						onContextMenu={(event) => event.preventDefault()}
						onPointerDown={(event) => {
							const pointers = pointersRef.current;
							if (event.button !== 0 || pointers.size === 2) return;
							event.preventDefault();
							event.currentTarget.setPointerCapture(event.pointerId);
							pointers.set(event.pointerId, {
								x: event.clientX,
								y: event.clientY,
							});
							if (pointers.size === 2) {
								didPinch.current = true;
								controls.cancelDragForPinch();
							} else controls.onPointerDown(event, "sphere");
						}}
						onPointerMove={movePointer}
						onPointerUp={(event) => endPointer(event)}
						onPointerCancel={(event) => endPointer(event, true)}
						onLostPointerCapture={(event) => endPointer(event, true)}
					/>
				</div>
				{bannerKey && (
					<p
						role="status"
						className="bg-background/90 pointer-events-none absolute inset-x-1 top-1 rounded p-1 text-xs"
					>
						{t(`mediaInspector.${bannerKey}`)}
					</p>
				)}
				<Button
					variant="secondary"
					size="icon"
					className="absolute right-1 bottom-1 size-7"
					aria-label={t("mediaInspector.reset")}
					title={t("mediaInspector.reset")}
					data-testid="panorama-sphere-reset"
					onClick={() => {
						preview.requestRefresh();
						controls.resetPose();
					}}
				>
					<RotateCcw size={14} />
				</Button>
			</div>
		</aside>
	);
}
