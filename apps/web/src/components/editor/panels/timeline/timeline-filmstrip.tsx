"use client";

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useResizeObserver } from "@/hooks/use-resize-observer";
import { findScrollParent } from "@/utils/browser";
import { cn } from "@/utils/ui";
import type { ThumbnailStrip } from "@/services/thumbnail-cache/types";
import type { RetimeConfig } from "@/lib/timeline";
import { getClipTimeAtSourceTime, getSourceTimeAtClipTime } from "@/lib/retime";
import { TICKS_PER_SECOND } from "@/lib/wasm";

interface TimelineFilmstripProps {
	strip: ThumbnailStrip | null;
	coverUrl?: string;
	stitchedCover?: { url: string; sourceEndSec: number };
	pixelsPerSecond: number;
	clipDurationSec: number;
	sourceStartSec: number;
	retime?: RetimeConfig;
	cellWidthPx: number;
	className?: string;
}

/**
 * Canvas filmstrip for a video clip on the timeline.
 *
 * Layout contract (see `docs/rimecut-feature-dev-timeline-thumb-design.md` §4.3):
 * - Cell footprint on screen is **constant** — zoom-in surfaces more cells,
 *   zoom-out folds them away. Sample density on the atlas is a fixed
 *   property of the source video, decoupled from timeline zoom.
 *
 * Visible missing cells show a loading ring until their atlas sample arrives.
 * Strip progress, scrolling and resizing schedule at most one redraw per frame.
 */
export function TimelineFilmstrip({
	strip,
	coverUrl,
	stitchedCover,
	pixelsPerSecond,
	clipDurationSec,
	sourceStartSec,
	retime,
	cellWidthPx,
	className,
}: TimelineFilmstripProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const scrollParentRef = useRef<HTMLElement | null>(null);
	const heightRef = useRef<number>(0);
	const rafRef = useRef<number | null>(null);

	// Mirror latest props into refs so `draw` (memoised) reads current
	// values without re-registering scroll / resize listeners each render.
	const stripRef = useRef(strip);
	const pxPerSecRef = useRef(pixelsPerSecond);
	const clipDurRef = useRef(clipDurationSec);
	const sourceStartRef = useRef(sourceStartSec);
	const retimeRef = useRef(retime);
	const cellWidthRef = useRef(cellWidthPx);
	stripRef.current = strip;
	pxPerSecRef.current = pixelsPerSecond;
	clipDurRef.current = clipDurationSec;
	sourceStartRef.current = sourceStartSec;
	retimeRef.current = retime;
	cellWidthRef.current = cellWidthPx;

	const clearCanvas = useCallback(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const ctx = canvas.getContext("2d");
		if (ctx) {
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.clearRect(0, 0, canvas.width, canvas.height);
		}
	}, []);

	const drawVisible = useCallback(
		(timestamp: number) => {
			const container = containerRef.current;
			const canvas = canvasRef.current;
			const height = heightRef.current;
			const currentStrip = stripRef.current;

			if (!container || !canvas || height <= 0) {
				clearCanvas();
				return false;
			}

			const containerRect = container.getBoundingClientRect();
			const elementWidth = containerRect.width;
			if (elementWidth <= 0) {
				clearCanvas();
				return false;
			}

			const scrollParent = scrollParentRef.current;
			let clipLeft: number;
			let clipRight: number;
			if (scrollParent) {
				const parentRect = scrollParent.getBoundingClientRect();
				if (
					containerRect.bottom <= Math.max(0, parentRect.top) ||
					containerRect.top >= Math.min(window.innerHeight, parentRect.bottom)
				) {
					clearCanvas();
					return false;
				}
				clipLeft = Math.max(
					0,
					Math.max(0, parentRect.left) - containerRect.left,
				);
				clipRight = Math.min(
					elementWidth,
					Math.min(window.innerWidth, parentRect.right) - containerRect.left,
				);
			} else {
				clipLeft = Math.max(0, -containerRect.left);
				clipRight = Math.min(
					elementWidth,
					window.innerWidth - containerRect.left,
				);
			}
			const visibleWidth = clipRight - clipLeft;
			if (visibleWidth <= 0) {
				clearCanvas();
				return false;
			}

			const dpr = window.devicePixelRatio || 1;
			const canvasW = Math.max(1, Math.ceil(visibleWidth * dpr));
			const canvasH = Math.max(1, Math.round(height * dpr));

			const cellWidth = Math.max(1, cellWidthRef.current);
			const pxPerSec = Math.max(1e-6, pxPerSecRef.current);
			const clipDurSec = Math.max(0, clipDurRef.current);
			const sourceStart = sourceStartRef.current;
			const atlasFrameCount = Math.max(1, currentStrip?.plan.frameCount ?? 1);
			const atlasCellSrcPx = currentStrip?.plan.frameWidthPx ?? cellWidth;
			const atlas = currentStrip?.atlas ?? null;
			const atlasCellSrcH = atlas?.height ?? 0;
			const atlasDurationSec = Math.max(
				1e-6,
				currentStrip?.plan.sourceDurationSec ?? clipDurSec,
			);

			if (
				canvas.width !== canvasW ||
				canvas.height !== canvasH ||
				canvas.style.width !== `${visibleWidth}px` ||
				canvas.style.height !== `${height}px` ||
				canvas.style.left !== `${clipLeft}px`
			) {
				canvas.width = canvasW;
				canvas.height = canvasH;
				canvas.style.width = `${visibleWidth}px`;
				canvas.style.height = `${height}px`;
				canvas.style.left = `${clipLeft}px`;
			}

			const ctx = canvas.getContext("2d");
			if (!ctx) return false;
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.clearRect(0, 0, canvasW, canvasH);
			ctx.imageSmoothingEnabled = true;
			ctx.imageSmoothingQuality = "low"; // fast — cells are small

			const firstCellIndex = Math.floor(clipLeft / cellWidth);
			const lastCellIndex = Math.ceil(clipRight / cellWidth);
			let loading = false;

			for (
				let cellIndex = firstCellIndex;
				cellIndex < lastCellIndex;
				cellIndex++
			) {
				const cellLeftEl = cellIndex * cellWidth;
				const cellRightEl = Math.min(cellLeftEl + cellWidth, elementWidth);
				const actualCellWidth = cellRightEl - cellLeftEl;
				if (actualCellWidth <= 0) continue;

				const cellCenterEl = cellLeftEl + actualCellWidth / 2;
				const clipTimeSec = Math.max(
					0,
					Math.min(clipDurSec, cellCenterEl / pxPerSec),
				);
				const srcTimeSec =
					sourceStart +
					getSourceTimeAtClipTime({
						clipTime: clipTimeSec,
						retime: retimeRef.current,
						sourceStart,
						timeScale: TICKS_PER_SECOND,
					});
				const atlasFrameFloat =
					(srcTimeSec / atlasDurationSec) * atlasFrameCount;
				const atlasFrameIdx = Math.max(
					0,
					Math.min(atlasFrameCount - 1, Math.floor(atlasFrameFloat)),
				);
				const sx = atlasFrameIdx * atlasCellSrcPx;

				const drawLeftEl = Math.max(cellLeftEl, clipLeft);
				const drawRightEl = Math.min(cellRightEl, clipRight);
				const drawWidthEl = drawRightEl - drawLeftEl;
				if (drawWidthEl <= 0) continue;

				const dxDevice = Math.round((drawLeftEl - clipLeft) * dpr);
				const dwDevice = Math.max(
					1,
					Math.round((drawRightEl - clipLeft) * dpr) - dxDevice,
				);

				const isSampled =
					atlas !== null && currentStrip?.sampledMask[atlasFrameIdx] === true;
				if (isSampled) {
					const sourceSlice = resolveFilmstripCellSlice({
						sourceWidth: atlasCellSrcPx,
						sourceHeight: atlasCellSrcH,
						cellHeight: height,
						cellLeft: cellLeftEl,
						cellWidth: actualCellWidth,
						drawLeft: drawLeftEl,
						drawRight: drawRightEl,
					});
					if (!sourceSlice) continue;
					ctx.drawImage(
						atlas,
						sx + sourceSlice.sourceX,
						0,
						sourceSlice.sourceWidth,
						atlasCellSrcH,
						dxDevice,
						0,
						dwDevice,
						canvasH,
					);
				} else if (!currentStrip?.complete) {
					loading = true;
					drawFilmstripLoadingRing(ctx, {
						x: (cellCenterEl - clipLeft) * dpr,
						y: canvasH / 2,
						radius: Math.min(7 * dpr, canvasH / 4, (actualCellWidth * dpr) / 4),
						angle: timestamp / 160,
					});
				}
			}
			return loading;
		},
		[clearCanvas],
	);

	const scheduleDraw = useCallback(() => {
		if (rafRef.current !== null) return;
		const redraw = (timestamp: number) => {
			rafRef.current = null;
			if (
				drawVisible(timestamp) &&
				!window.matchMedia("(prefers-reduced-motion: reduce)").matches
			)
				rafRef.current = requestAnimationFrame(redraw);
		};
		rafRef.current = requestAnimationFrame(redraw);
	}, [drawVisible]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: props are mirrored into refs; effect must still re-run to redraw when they change.
	useLayoutEffect(() => {
		scheduleDraw();
	}, [
		scheduleDraw,
		strip,
		pixelsPerSecond,
		clipDurationSec,
		sourceStartSec,
		retime,
		cellWidthPx,
	]);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		scrollParentRef.current = findScrollParent({ element: container });
		const scrollParent = scrollParentRef.current;
		scrollParent?.addEventListener("scroll", scheduleDraw, { passive: true });
		window.addEventListener("resize", scheduleDraw);
		scheduleDraw();
		return () => {
			scrollParent?.removeEventListener("scroll", scheduleDraw);
			window.removeEventListener("resize", scheduleDraw);
			if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
		};
	}, [scheduleDraw]);

	const onResize = useCallback(
		(entry: ResizeObserverEntry) => {
			heightRef.current = entry.contentRect.height;
			scheduleDraw();
		},
		[scheduleDraw],
	);
	useResizeObserver({ ref: containerRef, onResize });

	const plan = strip?.plan;
	const coverSourceEndSec = plan
		? plan.sourceDurationSec / plan.frameCount
		: (stitchedCover?.sourceEndSec ?? 0);
	const stitchedCoverWidth =
		stitchedCover &&
		(!plan || plan.frameAspectRatio === 2) &&
		!(strip?.atlas && strip.sampledMask[0]) &&
		coverSourceEndSec > sourceStartSec
			? Math.min(
					clipDurationSec,
					getClipTimeAtSourceTime({
						sourceTime: coverSourceEndSec - sourceStartSec,
						sourceStart: sourceStartSec,
						retime,
						timeScale: TICKS_PER_SECOND,
					}),
				) * pixelsPerSecond
			: 0;

	return (
		<div
			ref={containerRef}
			className={cn("absolute inset-0 overflow-hidden", className)}
			style={{ pointerEvents: "none" }}
		>
			{coverUrl && sourceStartSec === 0 && (
				<div
					aria-hidden="true"
					data-testid="timeline-filmstrip-cover"
					className="absolute inset-y-0 left-0 max-w-full bg-cover bg-center"
					style={{
						width: cellWidthPx,
						backgroundImage: `url(${coverUrl})`,
					}}
				/>
			)}
			{stitchedCover && stitchedCoverWidth > 0 && (
				<div
					aria-hidden="true"
					data-testid="timeline-filmstrip-cover"
					className="absolute inset-y-0 left-0 max-w-full bg-repeat-x"
					style={{
						width: stitchedCoverWidth,
						backgroundImage: `url(${stitchedCover.url})`,
						backgroundSize: `${cellWidthPx}px 100%`,
					}}
				/>
			)}
			<canvas ref={canvasRef} className="absolute top-0" />
		</div>
	);
}

/** Drawn on the viewport-sized canvas, so missing cells add no DOM nodes. */
export function drawFilmstripLoadingRing(
	ctx: CanvasRenderingContext2D,
	{
		x,
		y,
		radius,
		angle,
	}: { x: number; y: number; radius: number; angle: number },
) {
	ctx.save();
	ctx.lineWidth = Math.max(1, radius / 4);
	ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
	ctx.beginPath();
	ctx.arc(x, y, radius, 0, Math.PI * 2);
	ctx.stroke();
	ctx.strokeStyle = "rgba(255, 255, 255, 0.8)";
	ctx.lineCap = "round";
	ctx.beginPath();
	ctx.arc(x, y, radius, angle, angle + Math.PI * 1.4);
	ctx.stroke();
	ctx.restore();
}

export function resolveFilmstripCellSlice({
	sourceWidth,
	sourceHeight,
	cellHeight,
	cellLeft,
	cellWidth,
	drawLeft,
	drawRight,
}: {
	sourceWidth: number;
	sourceHeight: number;
	cellHeight: number;
	cellLeft: number;
	cellWidth: number;
	drawLeft: number;
	drawRight: number;
}): Readonly<{ sourceX: number; sourceWidth: number }> | null {
	if (
		![
			sourceWidth,
			sourceHeight,
			cellHeight,
			cellLeft,
			cellWidth,
			drawLeft,
			drawRight,
		].every(Number.isFinite) ||
		sourceWidth <= 0 ||
		sourceHeight <= 0 ||
		cellHeight <= 0 ||
		cellWidth <= 0 ||
		drawRight <= drawLeft
	)
		return null;
	const scale = Math.max(cellWidth / sourceWidth, cellHeight / sourceHeight);
	const renderedWidth = sourceWidth * scale;
	const cropLeft = Math.max(0, (renderedWidth - cellWidth) / 2);
	const visibleOffset = Math.max(0, drawLeft - cellLeft);
	const visibleWidth =
		Math.min(cellWidth, drawRight - cellLeft) - visibleOffset;
	if (visibleWidth <= 0) return null;
	const sourceX = (cropLeft + visibleOffset) / scale;
	return {
		sourceX: Math.max(0, Math.min(sourceWidth, sourceX)),
		sourceWidth: Math.max(
			0,
			Math.min(sourceWidth - sourceX, visibleWidth / scale),
		),
	};
}
