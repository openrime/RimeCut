"use client";

import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { GripHorizontal, MoveHorizontal, RotateCcw, X } from "lucide-react";
import type { MediaAsset } from "@/lib/media/types";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import {
	getPanoramaSphereSize,
	PANORAMA_SPHERE_INSPECTOR,
} from "@/services/renderer/panorama-sphere-frame";
import { usePanoramaCameraControls } from "./panorama-handles";

type PreviewStatus = "out_of_range" | "missing" | "source-unavailable" | "busy";

const WINDOW_INSET = 8;
const TITLE_HEIGHT = 32;
const DEFAULT_SIZE = 192;

// Match the projected sphere silhouette even when the bitmap arrives opaque.
const sphereRadius =
	50 /
	(Math.tan((PANORAMA_SPHERE_INSPECTOR.verticalFov * Math.PI) / 360) *
		Math.sqrt(PANORAMA_SPHERE_INSPECTOR.distance ** 2 - 1));

export function PanoramaSphereOverlay({
	trackId,
	elementId,
	mediaAsset,
	preferredSize,
	onSizeChange,
	onClose,
}: {
	trackId: string;
	elementId: string;
	mediaAsset: MediaAsset;
	preferredSize?: number;
	onSizeChange: (size: number) => void;
	onClose: () => void;
}) {
	const editor = useEditor();
	const t = useT("editor.panels");
	const common = useT("common");
	const preview = editor.renderer.panoramaSphere;
	const [portalRoot, setPortalRoot] = useState(
		() => document.fullscreenElement ?? document.body,
	);
	const [viewport, setViewport] = useState(() => ({
		width: window.innerWidth,
		height: window.innerHeight,
	}));
	const [position, setPosition] = useState<{ x: number; y: number }>();
	const windowDrag = useRef<{ x: number; y: number } | null>(null);
	const maxSize = Math.max(
		1,
		Math.min(viewport.width, viewport.height - TITLE_HEIGHT) - 2 * WINDOW_INSET,
	);
	const minSize = Math.min(64, maxSize);
	const size = Math.min(
		maxSize,
		Math.max(minSize, preferredSize ?? DEFAULT_SIZE),
	);
	const rightEdge = Math.max(
		WINDOW_INSET,
		viewport.width - size - WINDOW_INSET,
	);
	const bottomEdge = Math.max(
		WINDOW_INSET,
		viewport.height - size - TITLE_HEIGHT - WINDOW_INSET,
	);
	const left = Math.min(
		rightEdge,
		Math.max(WINDOW_INSET, position?.x ?? rightEdge),
	);
	const top = Math.min(bottomEdge, Math.max(WINDOW_INSET, position?.y ?? 56));

	useEffect(() => {
		const updateViewport = () => {
			setViewport({ width: window.innerWidth, height: window.innerHeight });
			preview.requestRefresh();
			editor.renderer.invalidate();
		};
		const updatePortal = () => {
			setPortalRoot(document.fullscreenElement ?? document.body);
			updateViewport();
		};
		window.addEventListener("resize", updateViewport);
		document.addEventListener("fullscreenchange", updatePortal);
		return () => {
			window.removeEventListener("resize", updateViewport);
			document.removeEventListener("fullscreenchange", updatePortal);
		};
	}, [editor, preview]);

	const controls = usePanoramaCameraControls();
	const { zoom, cancelSurface } = controls;
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const pointersRef = useRef(new Map<number, { x: number; y: number }>());
	const didPinch = useRef(false);
	const resizeOrigin = useRef<{ x: number; size: number } | null>(null);
	const [status, setStatus] = useState<PreviewStatus>();

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas || !portalRoot.contains(canvas)) return;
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
		portalRoot,
		cancelSurface,
		trackId,
		elementId,
		mediaAsset.id,
		mediaAsset.source,
	]);

	useEffect(() => {
		const canvas = canvasRef.current;
		const overlay = canvas?.parentElement;
		if (!canvas || !overlay || !portalRoot.contains(overlay)) return;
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
		overlay.addEventListener("wheel", wheel, { passive: false });
		return () => overlay.removeEventListener("wheel", wheel);
	}, [portalRoot, preview, zoom]);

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
	const resizeTo = (nextSize: number) => {
		const next = Math.min(maxSize, Math.max(minSize, Math.round(nextSize)));
		if (next === size) return;
		onSizeChange(next);
		preview.requestRefresh();
		editor.renderer.invalidate();
	};

	return createPortal(
		<section
			className="fixed z-30 overflow-hidden rounded-md border bg-background shadow-lg"
			style={{ left, top, width: size }}
			aria-label={t("mediaInspector.sphere")}
			data-testid="panorama-sphere-overlay"
		>
			<header className="flex h-8 items-center justify-between border-b bg-secondary">
				<button
					type="button"
					className="flex min-w-0 flex-1 cursor-move touch-none select-none items-center gap-1 px-2 text-left text-xs"
					data-testid="panorama-sphere-move"
					onPointerDown={(event) => {
						if (event.button !== 0 || windowDrag.current) return;
						event.currentTarget.setPointerCapture(event.pointerId);
						windowDrag.current = {
							x: event.clientX - left,
							y: event.clientY - top,
						};
					}}
					onPointerMove={(event) => {
						const origin = windowDrag.current;
						if (
							origin &&
							event.currentTarget.hasPointerCapture(event.pointerId)
						)
							setPosition({
								x: event.clientX - origin.x,
								y: event.clientY - origin.y,
							});
					}}
					onLostPointerCapture={() => {
						windowDrag.current = null;
					}}
					onKeyDown={(event) => {
						let dx = 0;
						let dy = 0;
						switch (event.key) {
							case "ArrowLeft":
								dx = -8;
								break;
							case "ArrowRight":
								dx = 8;
								break;
							case "ArrowUp":
								dy = -8;
								break;
							case "ArrowDown":
								dy = 8;
								break;
							default:
								return;
						}
						event.preventDefault();
						event.stopPropagation();
						setPosition({ x: left + dx, y: top + dy });
					}}
				>
					<GripHorizontal className="shrink-0" size={14} aria-hidden />
					<span className="truncate">{t("mediaInspector.sphere")}</span>
				</button>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="size-7"
					aria-label={common("actions.close")}
					title={common("actions.close")}
					data-testid="panorama-sphere-close"
					onClick={onClose}
				>
					<X size={14} />
				</Button>
			</header>
			<div className="relative aspect-square">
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
				{bannerKey && (
					<p
						role="status"
						className="bg-background/90 pointer-events-none absolute inset-x-1 top-1 rounded p-1 text-xs"
					>
						{t(`mediaInspector.${bannerKey}`)}
					</p>
				)}
				{minSize < maxSize && (
					<div
						role="slider"
						tabIndex={0}
						aria-label={t("mediaInspector.resize")}
						aria-valuemin={minSize}
						aria-valuemax={maxSize}
						aria-valuenow={size}
						title={t("mediaInspector.resize")}
						data-testid="panorama-sphere-resize"
						className="absolute bottom-1 left-1 flex size-7 touch-none cursor-ew-resize select-none items-center justify-center rounded-md bg-secondary text-secondary-foreground"
						onPointerDown={(event) => {
							if (event.button !== 0 || resizeOrigin.current) return;
							event.currentTarget.setPointerCapture(event.pointerId);
							resizeOrigin.current = { x: event.clientX, size };
						}}
						onPointerMove={(event) => {
							const origin = resizeOrigin.current;
							if (
								!origin ||
								!event.currentTarget.hasPointerCapture(event.pointerId)
							)
								return;
							resizeTo(origin.size + origin.x - event.clientX);
						}}
						onLostPointerCapture={() => {
							resizeOrigin.current = null;
						}}
						onKeyDown={(event) => {
							let next: number;
							switch (event.key) {
								case "ArrowUp":
								case "ArrowRight":
									next = size + 8;
									break;
								case "ArrowDown":
								case "ArrowLeft":
									next = size - 8;
									break;
								case "Home":
									next = minSize;
									break;
								case "End":
									next = maxSize;
									break;
								default:
									return;
							}
							event.preventDefault();
							event.stopPropagation();
							resizeTo(next);
						}}
					>
						<MoveHorizontal size={14} />
					</div>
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
		</section>,
		portalRoot,
	);
}
