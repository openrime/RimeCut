"use client";

import { useEffect, useRef, useState } from "react";
import { usePixelMaskSelection } from "@/lib/pixelmask/selection";
import { usePreviewViewport } from "./preview-viewport";

export function PixelMaskSelectionOverlay() {
	const state = usePixelMaskSelection();
	const viewport = usePreviewViewport();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const start = useRef<{ x: number; y: number } | null>(null);
	const [drag, setDrag] = useState<{
		x0: number;
		y0: number;
		x1: number;
		y1: number;
	} | null>(null);
	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas || !state.session) return;
		canvas.width = state.session.canvas.width;
		canvas.height = state.session.canvas.height;
		canvas.getContext("2d")?.drawImage(state.session.canvas, 0, 0);
	}, [state.session]);
	useEffect(() => {
		if (!state.session) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") usePixelMaskSelection.getState().cancel();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [state.session]);
	if (!state.session) return null;
	const { canvas } = state.session;
	const prompt = drag ?? (state.prompt?.kind === "box" ? state.prompt : null);
	const toPoint = (event: React.PointerEvent) => {
		const point = viewport.screenToCanvas({
			clientX: event.clientX,
			clientY: event.clientY,
		});
		return point
			? {
					x: Math.min(1, Math.max(0, point.x / canvas.width)),
					y: Math.min(1, Math.max(0, point.y / canvas.height)),
				}
			: null;
	};
	return (
		<div
			data-testid="pixelmask-selection-overlay"
			className="absolute inset-0 z-30 touch-none cursor-crosshair"
			onPointerDown={(event) => {
				if (state.status !== "selecting" || event.button !== 0) return;
				event.preventDefault();
				event.stopPropagation();
				const raw = viewport.screenToCanvas({
					clientX: event.clientX,
					clientY: event.clientY,
				});
				if (
					!raw ||
					raw.x < 0 ||
					raw.y < 0 ||
					raw.x > canvas.width ||
					raw.y > canvas.height
				)
					return;
				const point = toPoint(event);
				if (!point) return;
				event.currentTarget.setPointerCapture(event.pointerId);
				start.current = point;
				state.setPrompt(null);
				setDrag({ x0: point.x, y0: point.y, x1: point.x, y1: point.y });
			}}
			onPointerMove={(event) => {
				if (!start.current) return;
				const point = toPoint(event);
				if (!point) return;
				setDrag({
					x0: Math.min(start.current.x, point.x),
					y0: Math.min(start.current.y, point.y),
					x1: Math.max(start.current.x, point.x),
					y1: Math.max(start.current.y, point.y),
				});
			}}
			onPointerUp={(event) => {
				const point = toPoint(event);
				const origin = start.current;
				start.current = null;
				setDrag(null);
				if (event.currentTarget.hasPointerCapture(event.pointerId))
					event.currentTarget.releasePointerCapture(event.pointerId);
				if (!point || !origin) return;
				if (state.mode === "point")
					state.setPrompt({ kind: "point", x: point.x, y: point.y });
				else {
					const box = {
						kind: "box" as const,
						x0: Math.min(origin.x, point.x),
						y0: Math.min(origin.y, point.y),
						x1: Math.max(origin.x, point.x),
						y1: Math.max(origin.y, point.y),
					};
					if (
						(box.x1 - box.x0) * viewport.sceneWidth >= 4 &&
						(box.y1 - box.y0) * viewport.sceneHeight >= 4
					)
						state.setPrompt(box);
				}
			}}
			onPointerCancel={() => {
				start.current = null;
				setDrag(null);
			}}
			onLostPointerCapture={() => {
				start.current = null;
				setDrag(null);
			}}
		>
			<canvas
				ref={canvasRef}
				className="pointer-events-none absolute"
				style={{
					left: viewport.sceneLeft,
					top: viewport.sceneTop,
					width: viewport.sceneWidth,
					height: viewport.sceneHeight,
				}}
			/>
			{prompt && (
				<div
					className="pointer-events-none absolute border-2 border-primary bg-primary/10"
					style={{
						left: viewport.sceneLeft + prompt.x0 * viewport.sceneWidth,
						top: viewport.sceneTop + prompt.y0 * viewport.sceneHeight,
						width: (prompt.x1 - prompt.x0) * viewport.sceneWidth,
						height: (prompt.y1 - prompt.y0) * viewport.sceneHeight,
					}}
				/>
			)}
			{state.prompt?.kind === "point" && (
				<div
					className="pointer-events-none absolute size-3 rounded-full border-2 border-white bg-primary"
					style={{
						left: viewport.sceneLeft + state.prompt.x * viewport.sceneWidth - 6,
						top: viewport.sceneTop + state.prompt.y * viewport.sceneHeight - 6,
					}}
				/>
			)}
		</div>
	);
}
