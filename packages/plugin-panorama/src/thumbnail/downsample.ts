import type { AssetThumbnailVideoSample } from "@rimecut/api";

/**
 * Draw a mediabunny `VideoSample` into a square `OffscreenCanvas` at
 * the requested side length using the browser's 2D canvas downsampler.
 *
 * Chosen over uploading raw 4K frames into the GPU stitcher because:
 * - The browser's Canvas 2D `drawImage` is hardware-accelerated on all
 *   modern targets; 4K → 256 costs ~2 ms with high-quality bilinear.
 * - Keeps the stitcher's texture size fixed at compile time
 *   (`INPUT_SQUARE_PX`) so its pipeline / bind group are reused across
 *   assets — no per-asset re-allocation.
 * - `sample.draw()` manages the underlying `VideoFrame` lifecycle
 *   correctly (avoids `toCanvasImageSource` microtask-close hazard).
 *
 * The output is a real 2D canvas (`getContext("2d")`), so the caller
 * can pass it straight to `copyExternalImageToTexture` for GPU upload.
 */
export function downsampleToSquare({
	sample,
	size,
	canvas = new OffscreenCanvas(size, size),
}: {
	sample: AssetThumbnailVideoSample;
	size: number;
	canvas?: OffscreenCanvas;
}): OffscreenCanvas {
	const ctx = canvas.getContext(
		"2d",
	) as OffscreenCanvasRenderingContext2D | null;
	if (!ctx) {
		throw new Error(
			"[panorama-thumbnail] failed to get 2D context on downsample canvas",
		);
	}
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = "high";
	sample.draw(ctx, 0, 0, size, size);
	return canvas;
}
