import {
	panoramaAlignPose as wasmPanoramaAlignPose,
	panoramaDragPose as wasmPanoramaDragPose,
} from "rimecut-wasm";

export interface PanoramaPose {
	pan: number;
	tilt: number;
	roll: number;
}

export interface PanoramaCameraParams {
	erp: boolean;
	avm?: boolean;
	/** Rider-behind virtual-eye distance in metres; defaults to 4 (range 1..8). */
	avmDistance?: number;
	fov: number;
	distortion: number;
	aspect: number;
}

export interface PanoramaAdapterParams {
	panDirection: number;
	preView?: readonly number[];
}

export type PanoramaStatus = "pose" | "nochange" | "reset";
export interface PanoramaDragResult {
	status: PanoramaStatus;
	pose?: PanoramaPose;
	resetAnchor?: boolean;
}
export interface DragPanoramaPoseParams {
	/** Captured for the gesture segment, not the preceding preview frame. */
	camera: PanoramaCameraParams;
	pose: PanoramaPose;
	adapter: PanoramaAdapterParams;
	/** from is the segment anchor; to is the current pointer position. */
	delta: { from: [number, number]; to: [number, number] };
}

export interface AlignPanoramaPoseParams {
	adapter: PanoramaAdapterParams;
	target: PanoramaPose;
	reference: PanoramaPose;
}

export function dragPanoramaPose(
	options: DragPanoramaPoseParams,
): PanoramaDragResult {
	return wasmPanoramaDragPose(options) as PanoramaDragResult;
}

export function alignPanoramaPose(
	options: AlignPanoramaPoseParams,
): PanoramaPose {
	return wasmPanoramaAlignPose(options) as PanoramaPose;
}
