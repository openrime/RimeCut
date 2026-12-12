/**
 * Marker DOM element for the map view: a directional cone drawn as
 * SVG, positioned at the camera's current GPS point and rotated to its
 * current heading.
 *
 * Structure:
 *   <div class="map-view-heading-marker">      // MapLibre Marker anchor
 *     <div data-role="rotor" style="transform: rotate(0rad)">
 *       <svg class="cone" viewBox="…">…</svg>  // the FOV cone
 *     </div>
 *     <div class="dot" />                       // GPS position pip
 *   </div>
 *
 * Only the `rotor` div is rotated so the position dot stays a stable
 * circle regardless of heading. All styling is inline so the plugin
 * carries zero global CSS — the host doesn't need to import a
 * stylesheet from us.
 *
 * The cone half-angle defaults to 60° (HERO11 Superview ≈ 122° H FOV
 * → half-angle ≈ 61°). Callers can override when we know the exact
 * lens from `MediaTelemetry.lens`.
 */
export interface HeadingMarker {
	readonly root: HTMLDivElement;
	setYawRad(yawRad: number): void;
	/** Rebuild the cone for a new field of view (degrees). */
	setFovDeg(fovDeg: number): void;
	/** Show / hide the directional cone; the position dot stays. */
	setHeadingVisible(visible: boolean): void;
}

interface HeadingMarkerOptions {
	/** Total FOV in degrees, symmetric about the pointing direction. */
	fovDeg?: number;
	/** Cone radius in CSS pixels. */
	radiusPx?: number;
	color?: string;
}

const DEFAULT_FOV_DEG = 122; // GoPro Superview horizontal
const DEFAULT_RADIUS_PX = 40;
const DEFAULT_COLOR = "#2f7bff";

/**
 * Build the cone SVG. The cone is drawn pointing up (−Y) so that a
 * rotor `rotate(θ)` where θ=0 means "north" matches CSS's
 * clockwise-positive rotation convention. The map view feeds
 * `yawRad` in radians directly.
 */
function buildConeSvg({
	fovDeg,
	radiusPx,
	color,
	gradientId,
}: {
	fovDeg: number;
	radiusPx: number;
	color: string;
	gradientId: string;
}): string {
	// SVG coordinates: origin at cone tip (the camera position). The
	// cone opens upward toward −Y. We render inside a `2R × 2R`
	// viewBox centered at (0,0); CSS sizes the SVG to `2R × 2R` px
	// and the tip stays visually anchored on the pip.
	const half = (fovDeg / 2) * (Math.PI / 180);
	const r = radiusPx;
	const x1 = -r * Math.sin(half);
	const y1 = -r * Math.cos(half);
	const x2 = r * Math.sin(half);
	const y2 = -r * Math.cos(half);
	const d =
		fovDeg >= 359.999
			? `M 0 0 L 0 ${-r} A ${r} ${r} 0 1 1 0 ${r} A ${r} ${r} 0 1 1 0 ${-r} Z`
			: `M 0 0 L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${fovDeg > 180 ? 1 : 0} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;
	// A central rim tick (single line up the cone axis) makes rotation
	// visible even at sub-degree yaw changes — the eye tracks a hard
	// edge much better than a smooth gradient fill.
	const tickLen = r * 0.9;
	return `<svg viewBox="${-r} ${-r} ${2 * r} ${2 * r}" width="${2 * r}" height="${2 * r}" style="position:absolute;left:${-r}px;top:${-r}px;pointer-events:none;overflow:visible;">
		<defs>
			<radialGradient id="${gradientId}" cx="50%" cy="100%" r="100%">
				<stop offset="0%" stop-color="${color}" stop-opacity="0.75" />
				<stop offset="100%" stop-color="${color}" stop-opacity="0.05" />
			</radialGradient>
		</defs>
		<path d="${d}" fill="url(#${gradientId})" stroke="${color}" stroke-opacity="0.95" stroke-width="1.5" />
		<line x1="0" y1="0" x2="0" y2="${-tickLen}" stroke="${color}" stroke-opacity="0.95" stroke-width="2" stroke-linecap="round" />
	</svg>`;
}

/**
 * Build the position dot SVG. Separate element so `setHeadingVisible`
 * can hide the cone without touching the dot.
 */
function buildDotHtml(color: string): string {
	return `<div data-role="dot" style="width:14px;height:14px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,0.2);position:relative;z-index:1;"></div>`;
}

/**
 * Create a directional marker element ready to hand to
 * `new maplibregl.Marker({ element })`.
 *
 * The rotor's initial transform is `rotate(0rad)` so the cone points
 * north until the first `setYawRad` lands. That's the safe default —
 * a random initial angle would flash on mount.
 */
export function createHeadingMarker(
	options: HeadingMarkerOptions = {},
): HeadingMarker {
	let fovDeg = options.fovDeg ?? DEFAULT_FOV_DEG;
	const radiusPx = options.radiusPx ?? DEFAULT_RADIUS_PX;
	const color = options.color ?? DEFAULT_COLOR;

	const root = document.createElement("div");
	root.className = "map-view-heading-marker";
	root.style.cssText =
		"position:relative;width:14px;height:14px;transform-origin:center;";

	const rotor = document.createElement("div");
	rotor.dataset.role = "rotor";
	rotor.style.cssText =
		"position:absolute;left:50%;top:50%;width:0;height:0;transform:rotate(0rad);transform-origin:center;";
	// Each marker mints its own gradient id: SVG <defs> ids are
	// document-global; two markers on the page with the same id
	// would fight over the fill and the second-mounted cone would
	// render outlined-only. Cheap random suffix avoids collisions.
	const gradientId = `mvhg-${Math.random().toString(36).slice(2, 10)}`;
	rotor.innerHTML = buildConeSvg({ fovDeg, radiusPx, color, gradientId });
	root.appendChild(rotor);

	const dotWrap = document.createElement("div");
	dotWrap.innerHTML = buildDotHtml(color);
	// dotWrap contains a single child — hoist it out of the wrapper.
	const dot = dotWrap.firstElementChild;
	if (dot instanceof HTMLElement) {
		root.appendChild(dot);
	}

	return {
		root,
		setFovDeg(nextFovDeg: number) {
			if (
				!Number.isFinite(nextFovDeg) ||
				nextFovDeg <= 0 ||
				nextFovDeg > 360 ||
				nextFovDeg === fovDeg
			)
				return;
			fovDeg = nextFovDeg;
			rotor.innerHTML = buildConeSvg({
				fovDeg: nextFovDeg,
				radiusPx,
				color,
				gradientId,
			});
		},
		setYawRad(yawRad: number) {
			// CSS `rotate(θrad)` is CW-positive; `heading-track`
			// already converts to compass CW convention, so no sign
			// flip here.
			rotor.style.transform = `rotate(${yawRad}rad)`;
		},
		setHeadingVisible(visible: boolean) {
			rotor.style.display = visible ? "" : "none";
		},
	};
}
