"use client";

import { useEffect, useRef } from "react";

import { scopeService } from "@/services/scopes/scope-service";
import type { ScopeKind } from "@/services/scopes/types";

/**
 * A `<canvas>` that subscribes to `scopeService` for one `ScopeKind` and
 * presents its borrowed tile from the Worker-rendered bitmap atlas.
 *
 * The canvas's intrinsic size is set once to `width`×`height` (the pixel
 * grid of the scope tile); its rendered size is CSS-driven by the parent
 * via `className` — the parent's flex box picks the on-screen dimensions.
 */
export function ScopeCanvas({
	kind,
	width = 320,
	height = 320,
	className,
}: {
	kind: ScopeKind;
	width?: number;
	height?: number;
	className?: string;
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;

		const unsubscribe = scopeService.subscribe(kind, (result) => {
			if (canvas.width !== result.width || canvas.height !== result.height) {
				canvas.width = result.width;
				canvas.height = result.height;
			}
			ctx.clearRect(0, 0, canvas.width, canvas.height);
			ctx.drawImage(
				result.bitmap,
				result.sourceX,
				0,
				result.width,
				result.height,
				0,
				0,
				canvas.width,
				canvas.height,
			);
		});
		return unsubscribe;
	}, [kind]);

	return (
		<canvas
			ref={canvasRef}
			width={width}
			height={height}
			className={className}
			aria-label={`${kind} scope`}
		/>
	);
}
