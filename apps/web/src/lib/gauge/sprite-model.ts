/**
 * Structured sprite layer data for gauge widgets (design doc §3.3, v9
 * revision): each catalog entry's visual is declarative layer data —
 * path/arc/needle-polygon/text instructions with named parts and
 * rotation anchors. Workers have no DOMParser, so gauges never parse
 * SVG at runtime; SVG files in public/gauges are panel thumbnails and
 * authoring references only.
 */

/** A named, drivable part: layers sharing a part id move together. */
export interface SpritePartRef {
	part?: string;
}

export interface SpriteCircleLayer extends SpritePartRef {
	kind: "circle";
	cx: number;
	cy: number;
	r: number;
	fill?: string;
	stroke?: string;
	strokeWidth?: number;
}

export interface SpriteArcLayer extends SpritePartRef {
	kind: "arc";
	cx: number;
	cy: number;
	/** Outer radius of the arc band. */
	r: number;
	/** Band thickness. */
	width: number;
	/** Angles in degrees, compass-like 0 = up, clockwise positive. */
	startAngle: number;
	endAngle: number;
	fill: string;
}

export interface SpritePathLayer extends SpritePartRef {
	kind: "path";
	d: string;
	fill?: string;
	stroke?: string;
	strokeWidth?: number;
	strokeLineCap?: CanvasLineCap;
}

export interface SpriteTextLayer extends SpritePartRef {
	kind: "text";
	x: number;
	y: number;
	text?: string;
	/** Font size in sprite units. */
	fontSize: number;
	fill?: string;
	/** text-anchor equivalent: start | middle | end. */
	anchor?: "start" | "middle" | "end";
	fontWeight?: number;
	/** Monospaced gauge font family (registered via gauge-font). */
	monospace?: boolean;
}

/**
 * A layer whose geometry is a needle polygon around an anchor, driven by
 * `rotate`. Rendered as a filled polygon computed at draw time from the
 * gpx2video NeedleTypeBasic proportions (arc.cpp needle()).
 */
export interface SpriteNeedleLayer extends SpritePartRef {
	kind: "needle";
	/** Rotation anchor (gauge center). */
	cx: number;
	cy: number;
	/** Needle tip radius. */
	length: number;
	/** Tail half-width as a fraction of length. */
	baseWidth: number;
	fill: string;
}

export interface SpriteRectLayer extends SpritePartRef {
	kind: "rect";
	x: number;
	y: number;
	width: number;
	height: number;
	/** Rounded corner radius. */
	radius?: number;
	fill?: string;
	stroke?: string;
	strokeWidth?: number;
}

export type SpriteLayer =
	| SpriteCircleLayer
	| SpriteArcLayer
	| SpritePathLayer
	| SpriteTextLayer
	| SpriteNeedleLayer
	| SpriteRectLayer;

/** Rotation anchor for a part, in sprite coordinates. */
export interface SpriteAnchor {
	part: string;
	x: number;
	y: number;
}

/**
 * A full widget sprite: intrinsic size plus ordered layers plus part
 * anchors. Pure data — deterministic under JSON serialization, so
 * preview and export draw identical output.
 */
export interface GaugeSprite {
	width: number;
	height: number;
	layers: readonly SpriteLayer[];
	anchors: readonly SpriteAnchor[];
}
