import type { PanoramaCalibration } from "./contracts";

export type Mat3RowMajor = readonly [
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number,
];

export interface PanoramaViewAdapter {
	readonly panDirection: 1 | -1;
	readonly preView: Mat3RowMajor;
}

const IDENTITY: Mat3RowMajor = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);
const FLIP_X: Mat3RowMajor = Object.freeze([-1, 0, 0, 0, 1, 0, 0, 0, 1]);
const EQUIDISTANT: PanoramaViewAdapter = Object.freeze({
	panDirection: 1,
	preView: FLIP_X,
});
const DOUBLE_SPHERE: PanoramaViewAdapter = Object.freeze({
	panDirection: -1,
	preView: IDENTITY,
});
const EQUIRECTANGULAR: PanoramaViewAdapter = Object.freeze({
	panDirection: 1,
	preView: IDENTITY,
});

/**
 * Shared gesture/render basis. Gestures and rendering must resolve the same
 * adapter, otherwise pointer rays and the composited view diverge:
 * - `equidistant` / `mei`: panDirection = +1, preView = FLIP_X
 * - `double-sphere`: panDirection = -1, preView = identity
 * - `equirectangular`: panDirection = +1, preView = identity
 */
export function getPanoramaViewAdapter(
	kind: PanoramaCalibration["kind"],
): PanoramaViewAdapter {
	switch (kind) {
		case "equidistant":
		case "mei":
			return EQUIDISTANT;
		case "double-sphere":
			return DOUBLE_SPHERE;
		case "equirectangular":
			return EQUIRECTANGULAR;
	}
}
