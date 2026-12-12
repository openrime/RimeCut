import type { MovementRange } from "@rimecut/api";
import type { Transform } from "@/lib/rendering";

/** Invert the displayed clip transform; Rust receives canonical local UVs. */
export function panoramaCanvasPointToUv({
	point,
	canvasSize,
	transform,
}: {
	point: { x: number; y: number };
	canvasSize: { width: number; height: number };
	transform: Transform;
}): [number, number] | null {
	const { width, height } = canvasSize;
	if (
		width <= 0 ||
		height <= 0 ||
		![
			point.x,
			point.y,
			width,
			height,
			transform.position.x,
			transform.position.y,
			transform.rotate,
			transform.scaleX,
			transform.scaleY,
		].every(Number.isFinite) ||
		transform.scaleX === 0 ||
		transform.scaleY === 0 ||
		point.x < 0 ||
		point.y < 0 ||
		point.x > width ||
		point.y > height
	)
		return null;
	// Invert T·R·S analytically: subtract the translated centre, undo the
	// rotation, then undo the (possibly mirrored) scale. A DOMMatrix round trip
	// is unnecessary here and not portable across test/runtime environments.
	const radians = (transform.rotate * Math.PI) / 180;
	const cos = Math.cos(radians);
	const sin = Math.sin(radians);
	const dx = point.x - (width / 2 + transform.position.x);
	const dy = point.y - (height / 2 + transform.position.y);
	const unrotatedX = dx * cos + dy * sin;
	const unrotatedY = -dx * sin + dy * cos;
	const u = unrotatedX / (width * transform.scaleX) + 0.5;
	const v = unrotatedY / (height * transform.scaleY) + 0.5;
	return Number.isFinite(u) &&
		Number.isFinite(v) &&
		u >= 0 &&
		u <= 1 &&
		v >= 0 &&
		v <= 1
		? [u, v]
		: null;
}

export function interpolatePanoramaHandoff({
	initial,
	liveTarget,
	progress,
}: {
	initial: number;
	liveTarget: number;
	progress: number;
}): number {
	const eased = progress * progress * (3 - 2 * progress);
	return initial + (liveTarget - initial) * eased;
}

/** Rotation axes a pose commit owns. Roll is part of every committed pose. */
export type PanoramaGestureAxis = "pan" | "tilt" | "roll";
export type PanoramaPreviewAxis = PanoramaGestureAxis | "fov" | "distortion";

/**
 * One preview-authored camera value. Pose commits use the rotation axes; the
 * wheel path uses `fov`, so the path union covers both preview surfaces.
 * Static wheel FOV values retain continuous precision; keyed wheel edits keep
 * the original panel step policy.
 */
export interface PanoramaPropertyValueIntent {
	kind: "animation";
	action: "property-value";
	trackId: string;
	elementId: string;
	propertyPath: `panorama.${PanoramaPreviewAxis}`;
	capturedTime: number;
	value: number;
	keyframeId: string;
	precision?: "continuous";
}

/**
 * Axes owned by any movement range. This mirrors the Rust ownership guard
 * (`movement_owns_path`): a movement that declares a channel owns it for the
 * whole element, so writing a static value would be shadowed at playback.
 */
export function getPanoramaMovementOwnedAxes<Axis extends PanoramaPreviewAxis>({
	movements,
	axes,
}: {
	movements: readonly MovementRange[] | undefined;
	axes: readonly Axis[];
}): Axis[] {
	if (!movements || movements.length === 0) return [];
	return axes.filter((axis) =>
		movements.some((movement) =>
			Object.hasOwn(movement.channels ?? {}, `panorama.${axis}`),
		),
	);
}
