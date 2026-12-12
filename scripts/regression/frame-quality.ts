/**
 * Per-frame quality metrics used by the Phase 0 regression harness
 * (docs/rimecut-refactor.md §14.1.1). Pure numerics; consumers hand in
 * raw pixel buffers as `Uint8Array` (RGB, 8-bit per channel).
 *
 * PSNR is computed on the raw byte sequence — for RGB frames every
 * channel contributes equally, which matches the reference encoders
 * (ffmpeg's `psnr` filter, libvmaf `psnr` feature) when the sequence
 * is packed planar RGB or interleaved RGB.
 *
 * SSIM uses the standard C1/C2 constants (K1=0.01, K2=0.03, L=255)
 * against the derived luma channel; premium regression suites may
 * substitute a windowed implementation later, but for a Phase 0
 * sanity gate the global-mean form catches large regressions and
 * keeps the harness dependency-free.
 */

export interface FrameGeometry {
	readonly width: number;
	readonly height: number;
}

const RGB_CHANNELS = 3;
const MAX_INTENSITY = 255;
const SSIM_C1 = (0.01 * MAX_INTENSITY) ** 2;
const SSIM_C2 = (0.03 * MAX_INTENSITY) ** 2;

export function computePsnr(
	reference: Uint8Array,
	candidate: Uint8Array,
): number {
	if (reference.length !== candidate.length) {
		throw new Error(
			`computePsnr: length mismatch (reference=${reference.length}, candidate=${candidate.length})`,
		);
	}
	let sumSquaredError = 0;
	for (let index = 0; index < reference.length; index++) {
		const diff = reference[index] - candidate[index];
		sumSquaredError += diff * diff;
	}
	if (sumSquaredError === 0) return Number.POSITIVE_INFINITY;
	const mse = sumSquaredError / reference.length;
	return 10 * Math.log10((MAX_INTENSITY * MAX_INTENSITY) / mse);
}

function assertGeometry(
	buffer: Uint8Array,
	geometry: FrameGeometry,
	label: string,
): void {
	const expected = geometry.width * geometry.height * RGB_CHANNELS;
	if (buffer.length !== expected) {
		throw new Error(
			`${label}: buffer length ${buffer.length} does not match ${geometry.width}×${geometry.height}×${RGB_CHANNELS} = ${expected}`,
		);
	}
}

export function psnrForRgb(
	reference: Uint8Array,
	candidate: Uint8Array,
	geometry: FrameGeometry,
): number {
	assertGeometry(reference, geometry, "psnrForRgb.reference");
	assertGeometry(candidate, geometry, "psnrForRgb.candidate");
	return computePsnr(reference, candidate);
}

// Rec. 601 luma — matches the coefficients ffmpeg's `ssim` filter uses.
function lumaAt(buffer: Uint8Array, pixelIndex: number): number {
	const base = pixelIndex * RGB_CHANNELS;
	return (
		0.299 * buffer[base] +
		0.587 * buffer[base + 1] +
		0.114 * buffer[base + 2]
	);
}

export function computeSsimLuma(
	reference: Uint8Array,
	candidate: Uint8Array,
	geometry: FrameGeometry,
): number {
	assertGeometry(reference, geometry, "computeSsimLuma.reference");
	assertGeometry(candidate, geometry, "computeSsimLuma.candidate");
	if (reference.length === candidate.length) {
		let identical = true;
		for (let index = 0; index < reference.length; index++) {
			if (reference[index] !== candidate[index]) {
				identical = false;
				break;
			}
		}
		if (identical) return 1;
	}

	const pixelCount = geometry.width * geometry.height;
	let refSum = 0;
	let candSum = 0;
	for (let pixel = 0; pixel < pixelCount; pixel++) {
		refSum += lumaAt(reference, pixel);
		candSum += lumaAt(candidate, pixel);
	}
	const refMean = refSum / pixelCount;
	const candMean = candSum / pixelCount;

	let refVariance = 0;
	let candVariance = 0;
	let covariance = 0;
	for (let pixel = 0; pixel < pixelCount; pixel++) {
		const refDelta = lumaAt(reference, pixel) - refMean;
		const candDelta = lumaAt(candidate, pixel) - candMean;
		refVariance += refDelta * refDelta;
		candVariance += candDelta * candDelta;
		covariance += refDelta * candDelta;
	}
	refVariance /= pixelCount;
	candVariance /= pixelCount;
	covariance /= pixelCount;

	const numerator =
		(2 * refMean * candMean + SSIM_C1) * (2 * covariance + SSIM_C2);
	const denominator =
		(refMean * refMean + candMean * candMean + SSIM_C1) *
		(refVariance + candVariance + SSIM_C2);
	if (denominator === 0) return 0;
	return numerator / denominator;
}
