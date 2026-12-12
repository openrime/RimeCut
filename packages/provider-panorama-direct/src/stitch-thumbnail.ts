import type { DualFisheyeCalibration } from "@rimecut/panorama-contract";
import {
	PANORAMA_DIRECT_SHADER_ID,
	packDirectCalibration,
	packDirectParams,
} from "./panorama-direct-shader";

/**
 * Render a panoramic thumbnail by invoking the compositor's panorama shader
 * on an offscreen canvas. Both fisheye frames must already be uploaded as
 * GPU textures by VideoCache.
 *
 * Returns the offscreen canvas — caller does `canvas.toDataURL()` or
 * `canvas.toBlob()` as needed.
 *
 * Flow:
 *   Track 0 + Track 1 (already on GPU)
 *     → shared little-planet output camera (HFOV 120°)
 *     → 512×256 offscreen RT
 *     → returned canvas
 *
 * Cost: ~4ms total (1 draw call + readPixels of 512KB).
 */
export function renderPanoramaThumbnail(opts: {
	/**
	 * Compositor renderFrame — invoked with a single-pass descriptor.
	 * Typically `globalThis.__rimecut_compositor.renderToCanvas` or equivalent.
	 */
	renderFrame: (options: {
		canvas: HTMLCanvasElement | OffscreenCanvas;
		width: number;
		height: number;
		passes: Record<string, unknown>[];
	}) => void;
	/** GPU texture ID for front fisheye (already uploaded). */
	frontTextureId: string;
	/** GPU texture ID for rear fisheye (already uploaded). */
	rearTextureId: string;
	/** Rear frame source for aux texture upload (canvas/ImageBitmap). */
	rearTextureSource: TexImageSource;
	rearTextureWidth: number;
	rearTextureHeight: number;
	/** Dual-fisheye calibration from getCalibration(). */
	calibration: DualFisheyeCalibration;
	/** Original panorama source format descriptor. */
	sourceDevice?: string;
	/** Output width (default 512). */
	outputWidth?: number;
	/** Output height (default 256). */
	outputHeight?: number;
}): HTMLCanvasElement {
	const width = opts.outputWidth ?? 512;
	const height = opts.outputHeight ?? 256;

	// Reuse or create the offscreen canvas
	let canvas = thumbnailCanvasCache;
	if (!canvas || canvas.width !== width || canvas.height !== height) {
		canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		thumbnailCanvasCache = canvas;
	}

	const desc = {
		mode: "little-planet" as const,
		fov: 120,
		distortion: 0.6,
		pan: 0,
		tilt: 0,
		roll: 0,
	};
	const calibrationData = packDirectCalibration({
		model: opts.calibration.projectionModel,
		value: opts.calibration,
		sourceDevice: opts.sourceDevice,
	});

	const packedParams = packDirectParams({ desc, calibration: calibrationData });

	opts.renderFrame({
		canvas,
		width,
		height,
		passes: [
			{
				shader: PANORAMA_DIRECT_SHADER_ID,
				uniforms: {},
				packedParams,
				bindings: {
					calibration: { type: "f32_storage", data: calibrationData },
				},
				auxTextureId: opts.rearTextureId,
				auxTextureSource: opts.rearTextureSource,
				auxTextureWidth: opts.rearTextureWidth,
				auxTextureHeight: opts.rearTextureHeight,
			},
		],
	});

	return canvas;
}

let thumbnailCanvasCache: HTMLCanvasElement | null = null;
