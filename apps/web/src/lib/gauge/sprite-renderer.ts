import type { PartState } from "./driver-engine";
import { GAUGE_FONT_FAMILY } from "./gauge-font";
import type { GaugeSprite, SpriteLayer } from "./sprite-model";

/**
 * Single gauge rasterization module (design §4.4): one code path for
 * preview and export, OffscreenCanvas-only, zero `new Image()` and zero
 * DOM. `renderGaugeSprite` is a pure function of (sprite, states), so
 * identical inputs rasterize identically in both environments.
 */

const FONT_FAMILY_MONO = `"${GAUGE_FONT_FAMILY}", "Courier New", monospace`;

function degreesToRadians(deg: number): number {
	return (deg * Math.PI) / 180;
}

/**
 * Point on a compass-rose circle: 0° = up, clockwise positive — the
 * gpx2video `locate(angle, rDelta)` convention (arc.h:134).
 */
function locate({
	angle,
	radius,
	cx,
	cy,
}: {
	angle: number;
	radius: number;
	cx: number;
	cy: number;
}): { x: number; y: number } {
	const rad = degreesToRadians(angle);
	return {
		x: cx + radius * Math.sin(rad),
		y: cy - radius * Math.cos(rad),
	};
}

function drawArcLayer(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	layer: Extract<SpriteLayer, { kind: "arc" }>,
): void {
	ctx.beginPath();
	ctx.arc(
		layer.cx,
		layer.cy,
		layer.r - layer.width / 2,
		degreesToRadians(layer.startAngle - 90),
		degreesToRadians(layer.endAngle - 90),
	);
	ctx.lineWidth = layer.width;
	ctx.strokeStyle = layer.fill;
	ctx.lineCap = "butt";
	ctx.stroke();
}

function drawNeedleLayer(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	layer: Extract<SpriteLayer, { kind: "needle" }>,
	rotationDeg: number | undefined,
): void {
	const rotation = rotationDeg ?? 0;
	const tip = locate({
		angle: rotation,
		radius: layer.length,
		cx: layer.cx,
		cy: layer.cy,
	});
	const half = layer.length * layer.baseWidth;
	const left = locate({
		angle: rotation - 90,
		radius: half,
		cx: layer.cx,
		cy: layer.cy,
	});
	const right = locate({
		angle: rotation + 90,
		radius: half,
		cx: layer.cx,
		cy: layer.cy,
	});
	ctx.beginPath();
	ctx.moveTo(tip.x, tip.y);
	ctx.lineTo(left.x, left.y);
	ctx.lineTo(right.x, right.y);
	ctx.closePath();
	ctx.fillStyle = layer.fill;
	ctx.fill();
}

function drawTextLayer(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	layer: Extract<SpriteLayer, { kind: "text" }>,
	text: string | undefined,
): void {
	const content = layer.text ?? text;
	if (!content) return;
	ctx.fillStyle = layer.fill ?? "#ffffff";
	// Sprite model uses SVG text-anchor vocabulary; canvas wants center.
	const anchorMap = { start: "start", middle: "center", end: "end" } as const;
	ctx.textAlign = anchorMap[layer.anchor ?? "middle"];
	ctx.textBaseline = "middle";
	ctx.font = `${layer.fontWeight ?? 500} ${layer.fontSize}px ${
		layer.monospace ? FONT_FAMILY_MONO : "sans-serif"
	}`;
	ctx.fillText(content, layer.x, layer.y);
}

function applyLayerModifiers(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	layer: SpriteLayer,
	statesByPart: Record<string, PartState | undefined>,
	sprite: GaugeSprite,
): void {
	const part = "part" in layer ? layer.part : undefined;
	const state = part ? statesByPart[part] : undefined;
	if (part && state) {
		if (state.visible === false) return;
		if (state.rotationDeg !== undefined) {
			const anchor = sprite.anchors.find((a) => a.part === part);
			const pivotX = anchor?.x ?? sprite.width / 2;
			const pivotY = anchor?.y ?? sprite.height / 2;
			ctx.translate(pivotX, pivotY);
			ctx.rotate(degreesToRadians(state.rotationDeg));
			ctx.translate(-pivotX, -pivotY);
		}
		if (state.fill !== undefined && layer.kind === "rect") {
			drawFillClipped(ctx, layer, state.fill);
			return;
		}
	}
	switch (layer.kind) {
		case "circle":
			ctx.beginPath();
			ctx.arc(layer.cx, layer.cy, layer.r, 0, degreesToRadians(360));
			if (layer.fill) {
				ctx.fillStyle = layer.fill;
				ctx.fill();
			}
			if (layer.stroke) {
				ctx.strokeStyle = layer.stroke;
				ctx.lineWidth = layer.strokeWidth ?? 1;
				ctx.stroke();
			}
			break;
		case "arc":
			drawArcLayer(ctx, layer);
			break;
		case "path": {
			// Path2D keeps layer data declarative and worker-safe.
			const path = new Path2D(layer.d);
			if (layer.fill) {
				ctx.fillStyle = layer.fill;
				ctx.fill(path);
			}
			if (layer.stroke) {
				ctx.strokeStyle = layer.stroke;
				ctx.lineWidth = layer.strokeWidth ?? 1;
				ctx.lineCap = layer.strokeLineCap ?? "butt";
				ctx.stroke(path);
			}
			break;
		}
		case "text":
			drawTextLayer(ctx, layer, state?.text);
			break;
		case "needle":
			drawNeedleLayer(ctx, layer, state?.rotationDeg);
			break;
		case "rect":
			ctx.beginPath();
			ctx.roundRect(
				layer.x,
				layer.y,
				layer.width,
				layer.height,
				layer.radius ?? 0,
			);
			if (layer.fill) {
				ctx.fillStyle = layer.fill;
				ctx.fill();
			}
			if (layer.stroke) {
				ctx.strokeStyle = layer.stroke;
				ctx.lineWidth = layer.strokeWidth ?? 1;
				ctx.stroke();
			}
			break;
	}
}

function drawFillClipped(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	layer: Extract<SpriteLayer, { kind: "rect" }>,
	ratio: number,
): void {
	// Fill driver: clip the rect along its long axis to [0,1] ratio.
	const filledWidth = Math.max(0, Math.min(1, ratio)) * layer.width;
	ctx.save();
	ctx.beginPath();
	ctx.rect(layer.x, layer.y, filledWidth, layer.height);
	ctx.clip();
	ctx.beginPath();
	ctx.roundRect(layer.x, layer.y, layer.width, layer.height, layer.radius ?? 0);
	ctx.fillStyle = layer.fill ?? "#00cc00";
	ctx.fill();
	ctx.restore();
}

/**
 * Render a gauge sprite with the given part states onto a canvas. Pure
 * w.r.t. (sprite, states): deterministic, environment-neutral.
 */
export function renderGaugeSprite({
	ctx,
	sprite,
	states,
}: {
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
	sprite: GaugeSprite;
	states: readonly PartState[];
}): void {
	const statesByPart: Record<string, PartState | undefined> = {};
	for (const state of states) {
		statesByPart[state.part] = state;
	}
	for (const layer of sprite.layers) {
		ctx.save();
		applyLayerModifiers(ctx, layer, statesByPart, sprite);
		ctx.restore();
	}
}
