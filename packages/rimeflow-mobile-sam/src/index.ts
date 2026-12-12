export { MOBILE_SAM_PROFILE } from "./profile";
export type { PixelMaskProfile } from "./profile";

export type MobileSamPrompt =
	| {
			readonly kind: "box";
			readonly box: readonly [number, number, number, number];
	  }
	| {
			readonly kind: "points";
			readonly points: readonly {
				readonly x: number;
				readonly y: number;
				readonly label: 0 | 1;
			}[];
	  };

export interface MobileSamFloatTensor {
	readonly data: Float32Array;
	readonly dims: readonly number[];
}

/** The browser export owns resize/normalization internally; its input is HWC RGB255. */
export function mobileSamRgbTensor(rgba: Uint8ClampedArray): Float32Array {
	if (rgba.length % 4 !== 0) throw new Error("Invalid RGBA image length");
	const rgb = new Float32Array((rgba.length / 4) * 3);
	for (let source = 0, target = 0; source < rgba.length; source += 4) {
		rgb[target++] = rgba[source];
		rgb[target++] = rgba[source + 1];
		rgb[target++] = rgba[source + 2];
	}
	return rgb;
}

export function mobileSamPromptTensors(
	prompt: MobileSamPrompt,
	width: number,
	height: number,
): { pointCoords: Float32Array; pointLabels: Float32Array } {
	if (prompt.kind === "box") {
		const [x0, y0, x1, y1] = prompt.box;
		return {
			pointCoords: new Float32Array([
				x0 * width,
				y0 * height,
				x1 * width,
				y1 * height,
			]),
			pointLabels: new Float32Array([2, 3]),
		};
	}
	const point = prompt.points[0];
	if (!point) throw new Error("MobileSAM requires a prompt");
	return {
		pointCoords: new Float32Array([point.x * width, point.y * height, 0, 0]),
		pointLabels: new Float32Array([point.label, -1]),
	};
}

/** Select a candidate by predicted IoU, then map its restored logits to input-image R8. */
export function decodeMobileSamMask(
	logits: MobileSamFloatTensor,
	scores: MobileSamFloatTensor,
	width: number,
	height: number,
	threshold = 0,
): Uint8Array {
	const [batch, candidates, maskHeight, maskWidth] = logits.dims;
	if (
		logits.dims.length !== 4 ||
		batch !== 1 ||
		![candidates, maskWidth, maskHeight, width, height].every(
			(n) => Number.isInteger(n) && n > 0,
		) ||
		logits.data.length !== candidates * maskWidth * maskHeight ||
		scores.data.length !== candidates ||
		!Number.isFinite(threshold)
	) {
		throw new Error(
			"MobileSAM decoder returned invalid mask or score dimensions",
		);
	}
	let selected = 0;
	for (let candidate = 0; candidate < candidates; candidate++) {
		if (!Number.isFinite(scores.data[candidate]))
			throw new Error("MobileSAM returned a non-finite quality score");
		if (scores.data[candidate] > scores.data[selected]) selected = candidate;
	}
	const result = new Uint8Array(width * height);
	const offset = selected * maskWidth * maskHeight;
	for (let y = 0; y < height; y++) {
		const sy = Math.min(
			maskHeight - 1,
			Math.floor(((y + 0.5) * maskHeight) / height),
		);
		for (let x = 0; x < width; x++) {
			const sx = Math.min(
				maskWidth - 1,
				Math.floor(((x + 0.5) * maskWidth) / width),
			);
			const value = logits.data[offset + sy * maskWidth + sx];
			if (!Number.isFinite(value))
				throw new Error("MobileSAM returned non-finite mask logits");
			result[y * width + x] = value > threshold ? 255 : 0;
		}
	}
	return result;
}
