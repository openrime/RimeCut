import { getPanoramaViewAdapter } from "@rimecut/panorama-contract";
import {
	avmTrackingViewDirection,
	outputCameraDirection,
	outputCameraPoint,
} from "rimecut-wasm";

export type PanoramaTrackingMode = "little-planet" | "erp" | "avm";

/** Input calibration identity; independent of the output-camera geometry. */
export type PanoramaTrackingSourceModel =
	| "equirectangular"
	| "equidistant"
	| "mei"
	| "double-sphere";

export interface PanoramaTrackingProjection {
	readonly mode: PanoramaTrackingMode;
	readonly fov: number;
	readonly distortion: number;
	readonly aspect: number;
	/** Rider-behind virtual-eye distance in metres; defaults to 4 (range 1..8). */
	readonly avmDistance?: number;
	readonly pan?: number;
	readonly tilt?: number;
	readonly roll?: number;
	/** Defaults to `"equirectangular"` when the source model is unknown. */
	readonly sourceModel?: PanoramaTrackingSourceModel;
}

interface Point {
	readonly x: number;
	readonly y: number;
}

export interface Bounds extends Point {
	readonly width: number;
	readonly height: number;
}

interface Direction {
	readonly x: number;
	readonly y: number;
	readonly z: number;
}

const DEG_TO_RAD = Math.PI / 180;
const TRACKING_LATITUDE_SPAN = Math.PI;
const EPSILON = 1e-9;

type PanoramaAngles = { readonly pan: number; readonly tilt: number };
type PanoramaCenteringProjection = Pick<
	PanoramaTrackingProjection,
	"mode" | "avmDistance" | "sourceModel"
>;

/** Camera orientation that centers a canonical ERP tracking point. */
export function trackingPointToPanoramaAngles(point: Point): PanoramaAngles;
export function trackingPointToPanoramaAngles(
	point: Point,
	projection: PanoramaCenteringProjection | undefined,
): PanoramaAngles | null;
export function trackingPointToPanoramaAngles(
	point: Point,
	projection?: PanoramaCenteringProjection,
): PanoramaAngles | null {
	if (projection?.mode !== "avm") {
		return { pan: -(point.x - 0.5) * 360, tilt: (point.y - 0.5) * 180 };
	}
	if (
		!Number.isFinite(point.x) ||
		!Number.isFinite(point.y) ||
		point.y < 0 ||
		point.y > 1
	)
		return null;
	const longitude = (point.x - 0.5) * 2 * Math.PI;
	const latitude = (point.y - 0.5) * Math.PI;
	const adapter = getPanoramaViewAdapter(
		projection.sourceModel ?? "equirectangular",
	);
	const ray = avmTrackingViewDirection(
		Math.sin(longitude) * Math.cos(latitude),
		Math.sin(latitude),
		Math.cos(longitude) * Math.cos(latitude),
		projection.avmDistance,
		adapter,
	);
	if (!ray) return null;
	// Current shared adapters flip X and/or yaw handedness; the bowl helper
	// returns the forced-ERP canonical ray rather than the shader world ray.
	return {
		pan:
			(-Math.atan2(ray[0], ray[2]) / DEG_TO_RAD) *
			adapter.panDirection *
			adapter.preView[0],
		tilt: Math.asin(Math.max(-1, Math.min(1, ray[1]))) / DEG_TO_RAD,
	};
}

/** Selects the equivalent pan angle nearest the previous baked sample. */
export function unwrapPanoramaPan(pan: number, previousPan: number): number {
	if (!Number.isFinite(pan) || !Number.isFinite(previousPan)) return pan;
	return pan + 360 * Math.round((previousPan - pan) / 360);
}

function isUnrotatedErp(projection: PanoramaTrackingProjection): boolean {
	return (
		projection.mode === "erp" &&
		(projection.pan ?? 0) === 0 &&
		(projection.tilt ?? 0) === 0 &&
		(projection.roll ?? 0) === 0
	);
}

function normalize(direction: Direction): Direction {
	const length = Math.hypot(direction.x, direction.y, direction.z);
	if (!Number.isFinite(length) || length <= EPSILON) {
		return { x: 0, y: 0, z: 1 };
	}
	return {
		x: direction.x / length,
		y: direction.y / length,
		z: direction.z / length,
	};
}

function rotateX(direction: Direction, angle: number): Direction {
	const cosine = Math.cos(angle);
	const sine = Math.sin(angle);
	return {
		x: direction.x,
		y: cosine * direction.y + sine * direction.z,
		z: -sine * direction.y + cosine * direction.z,
	};
}

function rotateY(direction: Direction, angle: number): Direction {
	const cosine = Math.cos(angle);
	const sine = Math.sin(angle);
	return {
		x: cosine * direction.x - sine * direction.z,
		y: direction.y,
		z: sine * direction.x + cosine * direction.z,
	};
}

function rotateZ(direction: Direction, angle: number): Direction {
	const cosine = Math.cos(angle);
	const sine = Math.sin(angle);
	return {
		x: cosine * direction.x + sine * direction.y,
		y: -sine * direction.x + cosine * direction.y,
		z: direction.z,
	};
}

function rotatePreviewToTracking(
	direction: Direction,
	projection: PanoramaTrackingProjection,
): Direction {
	const rolled = rotateZ(direction, (projection.roll ?? 0) * DEG_TO_RAD);
	const pitched = rotateX(rolled, (projection.tilt ?? 0) * DEG_TO_RAD);
	return rotateY(pitched, (projection.pan ?? 0) * DEG_TO_RAD);
}

function rotateTrackingToPreview(
	direction: Direction,
	projection: PanoramaTrackingProjection,
): Direction {
	const unpanned = rotateY(direction, -(projection.pan ?? 0) * DEG_TO_RAD);
	const unpitched = rotateX(unpanned, -(projection.tilt ?? 0) * DEG_TO_RAD);
	return rotateZ(unpitched, -(projection.roll ?? 0) * DEG_TO_RAD);
}

function displayPointToDirection(
	point: Point,
	projection: PanoramaTrackingProjection,
): Direction | null {
	const value = outputCameraDirection(
		projection.mode === "erp",
		projection.fov,
		projection.distortion,
		projection.aspect,
		point.x,
		point.y,
		projection.mode === "avm",
		projection.avmDistance,
		projection.mode === "avm" ? projection.pan : undefined,
		projection.mode === "avm" ? projection.tilt : undefined,
		projection.mode === "avm" ? projection.roll : undefined,
		projection.mode === "avm"
			? getPanoramaViewAdapter(projection.sourceModel ?? "equirectangular")
			: undefined,
	);
	return value ? { x: value[0], y: value[1], z: value[2] } : null;
}

function directionToDisplayPoint(
	direction: Direction,
	projection: PanoramaTrackingProjection,
): Point | null {
	const value = outputCameraPoint(
		projection.mode === "erp",
		projection.fov,
		projection.distortion,
		projection.aspect,
		direction.x,
		direction.y,
		direction.z,
		projection.mode === "avm",
		projection.avmDistance,
		projection.mode === "avm" ? projection.pan : undefined,
		projection.mode === "avm" ? projection.tilt : undefined,
		projection.mode === "avm" ? projection.roll : undefined,
		projection.mode === "avm"
			? getPanoramaViewAdapter(projection.sourceModel ?? "equirectangular")
			: undefined,
	);
	return value ? { x: value[0], y: value[1] } : null;
}

/** Converts the visible panorama projection into the canonical full-ERP tracking frame. */
export function displayPointToTrackingPoint(
	point: Point,
	projection: PanoramaTrackingProjection,
): Point | null {
	const previewDirection = displayPointToDirection(point, projection);
	if (!previewDirection) return null;
	const trackingDirection = normalize(
		projection.mode === "avm"
			? previewDirection
			: rotatePreviewToTracking(previewDirection, projection),
	);
	const latitude = Math.asin(Math.max(-1, Math.min(1, trackingDirection.y)));
	if (Math.abs(latitude) > TRACKING_LATITUDE_SPAN * 0.5 + EPSILON) return null;
	const longitude = Math.atan2(trackingDirection.x, trackingDirection.z);
	return {
		x: (((longitude / (2 * Math.PI) + 0.5) % 1) + 1) % 1,
		y: latitude / TRACKING_LATITUDE_SPAN + 0.5,
	};
}

/** Projects a canonical ERP tracking point back onto the current panorama preview. */
export function trackingPointToDisplayPoint(
	point: Point,
	projection: PanoramaTrackingProjection,
): Point | null {
	if (
		!Number.isFinite(point.x) ||
		!Number.isFinite(point.y) ||
		point.y < 0 ||
		point.y > 1
	) {
		return null;
	}
	const longitude = (point.x - 0.5) * 2 * Math.PI;
	const latitude = (point.y - 0.5) * TRACKING_LATITUDE_SPAN;
	const latitudeCosine = Math.cos(latitude);
	const trackingDirection = {
		x: Math.sin(longitude) * latitudeCosine,
		y: Math.sin(latitude),
		z: Math.cos(longitude) * latitudeCosine,
	};
	return directionToDisplayPoint(
		projection.mode === "avm"
			? trackingDirection
			: rotateTrackingToPreview(trackingDirection, projection),
		projection,
	);
}

/** Samples the perimeter of a display-space box at fixed density, in
 * sequential clockwise ring order so consumers can render it directly as a
 * closed polygon. The four corners are included exactly once. */
function sampleBoundsPerimeter(bounds: Bounds, stepsPerEdge = 8): Point[] {
	const points: Point[] = [];
	// Top edge, left -> right (includes top-left and top-right corners).
	for (let step = 0; step <= stepsPerEdge; step += 1) {
		const progress = step / stepsPerEdge;
		points.push({
			x: bounds.x + bounds.width * progress,
			y: bounds.y,
		});
	}
	// Right edge, top -> bottom (includes bottom-right corner).
	for (let step = 1; step <= stepsPerEdge; step += 1) {
		const progress = step / stepsPerEdge;
		points.push({
			x: bounds.x + bounds.width,
			y: bounds.y + bounds.height * progress,
		});
	}
	// Bottom edge, right -> left (includes bottom-left corner).
	for (let step = stepsPerEdge - 1; step >= 0; step -= 1) {
		const progress = step / stepsPerEdge;
		points.push({
			x: bounds.x + bounds.width * progress,
			y: bounds.y + bounds.height,
		});
	}
	// Left edge, bottom -> top (polygon closes back to the first point).
	for (let step = stepsPerEdge - 1; step >= 1; step -= 1) {
		const progress = step / stepsPerEdge;
		points.push({ x: bounds.x, y: bounds.y + bounds.height * progress });
	}
	return points;
}

/** Converts a box drawn on the projected preview into an ERP tracking-space
 * **outline**: the perimeter points mapped point-wise through the exact
 * display→tracking chain, then longitude-chain-unwrapped so the stored
 * outline stays contiguous even when the seed straddles the ERP seam (x may
 * leave [0,1); `trackingPointToDisplayPoint` is longitude-periodic and
 * accepts it). Unlike `displayBoundsToTrackingBounds`, which returns an
 * axis-aligned ERP box (and therefore widens by the spherical
 * latitude-compression AABB, ~50% at 58° tilt), the outline is a faithful
 * point-wise image of what the user drew. Project it back with
 * `trackingOutlineToDisplayOutline` for a lossless polygonal ROI overlay. */
export function displayBoundsToTrackingOutline(
	bounds: Bounds,
	projection: PanoramaTrackingProjection,
): Point[] | null {
	if (isUnrotatedErp(projection)) {
		return unwrapLongitudeChain(sampleBoundsPerimeter(bounds));
	}
	const mapped = sampleBoundsPerimeter(bounds)
		.map((point) => displayPointToTrackingPoint(point, projection))
		.filter((point): point is Point => point !== null);
	return mapped.length >= 4 ? unwrapLongitudeChain(mapped) : null;
}

/** Projects an ERP tracking-space outline back onto the visible panorama
 * preview, point-wise. Returns `null` when every point falls outside the
 * visible frustum (nothing to draw). In ERP display mode the polygon is
 * longitude-chain-unwrapped so a seam-crossing ROI renders as one
 * contiguous shape (x may leave [0,1); the overlay renders seam copies). */
export function trackingOutlineToDisplayOutline(
	outline: readonly Point[],
	projection: PanoramaTrackingProjection,
): Point[] | null {
	const points = outline
		.map((point) => trackingPointToDisplayPoint(point, projection))
		.filter((point): point is Point => point !== null);
	if (points.length < 3) return null;
	return projection.mode === "erp" ? unwrapLongitudeChain(points) : points;
}

function sampleBounds(bounds: Bounds): Point[] {
	const points: Point[] = [];
	for (let step = 0; step <= 4; step += 1) {
		const progress = step / 4;
		const x = bounds.x + bounds.width * progress;
		const y = bounds.y + bounds.height * progress;
		points.push(
			{ x, y: bounds.y },
			{ x, y: bounds.y + bounds.height },
			{ x: bounds.x, y },
			{ x: bounds.x + bounds.width, y },
		);
	}
	points.push({
		x: bounds.x + bounds.width * 0.5,
		y: bounds.y + bounds.height * 0.5,
	});
	return points;
}

/** Both the canonical tracking frame and every panorama display mode map
 * longitude onto a periodic x (wraps at 1 — the ERP seam). Enclosing bounds
 * must therefore place the seam inside the largest gap between the sorted
 * points, or a cluster straddling x=0/1 explodes into a ~330° box. The
 * returned interval starts in [0,1) and may extend past 1: the unwrapped
 * representation of a seam-crossing region. */
function enclosingBoundsPeriodic(points: readonly Point[]): Bounds | null {
	if (points.length === 0) return null;
	let minY = Number.POSITIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	const sortedXs = points.map((point) => point.x).sort((a, b) => a - b);
	for (const point of points) {
		minY = Math.min(minY, point.y);
		maxY = Math.max(maxY, point.y);
	}
	let seamIndex = sortedXs.length - 1;
	let largestGap = sortedXs[0] + 1 - sortedXs[sortedXs.length - 1];
	for (let index = 1; index < sortedXs.length; index += 1) {
		const gap = sortedXs[index] - sortedXs[index - 1];
		if (gap > largestGap) {
			largestGap = gap;
			seamIndex = index - 1;
		}
	}
	const start = sortedXs[(seamIndex + 1) % sortedXs.length];
	const end = sortedXs[seamIndex];
	// seamIndex === last means the largest gap is the wrap gap: a plain
	// difference, bit-stable with the naive AABB for non-crossing input.
	// Otherwise the interval crosses the seam and unwraps past 1.
	const width = end >= start ? end - start : end + 1 - start;
	return {
		x: start,
		y: minY,
		width,
		height: maxY - minY,
	};
}

/** Re-anchors a sequential perimeter so consecutive longitude samples stay
 * within half a period of their predecessor. Perimeter sampling is dense, so
 * adjacency is guaranteed; the unwrapped chain may leave [0,1] (the caller
 * renders seam-crossing shapes as split/duplicated pieces). */
function unwrapLongitudeChain(points: readonly Point[]): Point[] {
	const unwrapped: Point[] = [];
	let previousX: number | null = null;
	for (const point of points) {
		const x: number =
			previousX === null
				? point.x
				: previousX + ((((point.x - previousX) % 1) + 1.5) % 1) - 0.5;
		unwrapped.push({ x, y: point.y });
		previousX = x;
	}
	return unwrapped;
}

/** Enclosing AABB of tracking-space points; used to keep the legacy `bbox`
 * field (the YOLO seed contract) consistent with an outline. */
export function enclosingTrackingBounds(
	points: readonly Point[],
): Bounds | null {
	return enclosingBoundsPeriodic(points);
}

/** Converts a box drawn on the projected preview into an ERP tracking AABB
 * (legacy `bbox` field / YOLO seed contract). */
export function displayBoundsToTrackingBounds(
	bounds: Bounds,
	projection: PanoramaTrackingProjection,
): Bounds | null {
	// Identity for the unrotated ERP display: bit-stable and cheaper than
	// the point round-trip, and an input interval is already the wrapped
	// seam-crossing representation this contract returns.
	if (isUnrotatedErp(projection)) return bounds;
	const points = sampleBounds(bounds)
		.map((point) => displayPointToTrackingPoint(point, projection))
		.filter((point): point is Point => point !== null);
	return enclosingBoundsPeriodic(points);
}

/** Projects a tracked ERP box onto the visible panorama preview. Returns the
 * seam-aware display AABB: for ERP display mode the interval may start in
 * [0,1) and extend past 1 when the box straddles the visible seam. */
export function trackingBoundsToDisplayBounds(
	bounds: Bounds,
	projection: PanoramaTrackingProjection,
): Bounds | null {
	if (isUnrotatedErp(projection)) return bounds;
	const points = sampleBounds(bounds)
		.map((point) => trackingPointToDisplayPoint(point, projection))
		.filter((point): point is Point => point !== null);
	return enclosingBoundsPeriodic(points);
}
