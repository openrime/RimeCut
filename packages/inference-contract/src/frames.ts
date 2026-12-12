export type InferenceFrame =
	| {
			readonly kind: "image-bitmap";
			readonly frame: number;
			readonly time: number;
			readonly width: number;
			readonly height: number;
			readonly source: ImageBitmap;
	  }
	| {
			readonly kind: "video-frame";
			readonly frame: number;
			readonly time: number;
			readonly width: number;
			readonly height: number;
			readonly source: VideoFrame;
	  }
	| {
			readonly kind: "rgba8";
			readonly frame: number;
			readonly time: number;
			readonly width: number;
			readonly height: number;
			readonly pixels: ArrayBuffer;
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isInferenceFrame(value: unknown): value is InferenceFrame {
	if (
		!isRecord(value) ||
		!isFiniteNumber(value.frame) ||
		!isFiniteNumber(value.time)
	)
		return false;
	if (!isPositiveInteger(value.width) || !isPositiveInteger(value.height))
		return false;
	if (value.kind === "image-bitmap") {
		return typeof value.source === "object" && value.source !== null;
	}
	if (value.kind === "video-frame") {
		return typeof value.source === "object" && value.source !== null;
	}
	if (value.kind === "rgba8") {
		return value.pixels instanceof ArrayBuffer;
	}
	return false;
}
