"use client";

import { useEffect, useRef, useState } from "react";
import type { PropertyTabContext } from "@rimecut/api/react";
import { projectTrackToCanvas, type ProjectedTrack } from "../track-projection";
import { useMapViewT } from "../use-map-view-t";
import { useCurrentPosition } from "./use-current-position";

/**
 * Canvas-based track view — used when MapLibre can't reach any basemap
 * (all six sources unreachable, corporate firewall, offline demo).
 * Draws only the shape of the track and the current position; no basemap,
 * no zoom, no attribution needed.
 *
 * The polyline is projected in Web Mercator so the shape matches what
 * MapLibre would render at some zoom — swapping to the fallback stays
 * visually consistent with what the user just saw.
 */

interface CanvasFallbackProps {
	track: ProjectedTrack;
	ctx: PropertyTabContext;
	reason?: string;
}

export default function CanvasFallback({
	track,
	ctx,
	reason,
}: CanvasFallbackProps) {
	const t = useMapViewT();
	const containerRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const [size, setSize] = useState<{ w: number; h: number } | null>(null);

	const currentSample = useCurrentPosition(track, ctx);

	// Observe the containing div; canvas gets a resolution-matched raster
	// buffer with devicePixelRatio.
	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		const ro = new ResizeObserver((entries) => {
			for (const entry of entries) {
				const { width, height } = entry.contentRect;
				setSize({ w: Math.floor(width), h: Math.floor(height) });
			}
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	// Redraw whenever size, track, or current sample changes. All three
	// are stable across paints except sample, which flips at rAF cadence
	// during playback — the whole draw fits easily inside one frame.
	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas || !size) return;
		const dpr = window.devicePixelRatio || 1;
		canvas.width = Math.floor(size.w * dpr);
		canvas.height = Math.floor(size.h * dpr);
		canvas.style.width = `${size.w}px`;
		canvas.style.height = `${size.h}px`;
		const ctx2 = canvas.getContext("2d");
		if (!ctx2) return;
		ctx2.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx2.clearRect(0, 0, size.w, size.h);

		// Faint neutral backdrop — mirrors the muted panel background so
		// the polyline reads as figure-on-ground.
		ctx2.fillStyle = "rgba(120,120,120,0.06)";
		ctx2.fillRect(0, 0, size.w, size.h);

		const projected = projectTrackToCanvas(track, {
			width: size.w,
			height: size.h,
			padding: 12,
		});
		if (!projected) return; // degenerate — caller renders the hint

		// Track polyline.
		ctx2.strokeStyle = "#2f7bff";
		ctx2.lineWidth = 2;
		ctx2.lineCap = "round";
		ctx2.lineJoin = "round";
		ctx2.beginPath();
		for (let i = 0; i < projected.polyline.length; i++) {
			const p = projected.polyline[i]!;
			if (i === 0) ctx2.moveTo(p.x, p.y);
			else ctx2.lineTo(p.x, p.y);
		}
		ctx2.stroke();

		// Current position marker.
		const cur = currentSample
			? projected.mapSample(currentSample.lon, currentSample.lat)
			: projected.polyline[0];
		if (cur) {
			ctx2.fillStyle = "#2f7bff";
			ctx2.strokeStyle = "#ffffff";
			ctx2.lineWidth = 2;
			ctx2.beginPath();
			ctx2.arc(cur.x, cur.y, 5, 0, Math.PI * 2);
			ctx2.fill();
			ctx2.stroke();
		}
	}, [size, track, currentSample]);

	return (
		<div
			ref={containerRef}
			className="relative h-full w-full"
			data-testid="map-view-canvas-fallback"
		>
			<canvas ref={canvasRef} className="block h-full w-full" />
			<div className="text-muted-foreground absolute left-1.5 top-1.5 rounded-sm bg-black/40 px-1.5 py-0.5 text-[10px] text-white">
				{reason ?? t("plugin.map-view.fallback.offline_track_only")}
			</div>
		</div>
	);
}
