import { FpsSampler } from "./fps-sampler";

/**
 * Frames-per-second of the browser's rAF callback loop.
 *
 * Ticks in a global rAF loop started once at app boot; independent of any
 * component lifecycle. Reading this next to {@link previewSampler} lets you
 * distinguish "browser is downgrading" (rAF drops) from "compositor is
 * dropping frames" (rAF stays at 60 but preview lags).
 */
export const rafSampler = new FpsSampler();

/**
 * Frames-per-second actually rendered by the preview compositor.
 *
 * Tick this only after `renderer.render()` succeeds — skipped rAF frames
 * (where the compositor short-circuits because nothing changed) must NOT
 * count. See `apps/web/src/components/editor/panels/preview/index.tsx` for
 * the sole tick site.
 */
export const previewSampler = new FpsSampler();

/**
 * Frames-per-second successfully decoded by WebCodecs or the native cache,
 * summed across active pipelines. Only the primary of a dual-track pair
 * counts; native cache hits, duplicate PTS and thumbnail captures do not.
 */
export const decodingSampler = new FpsSampler();

/**
 * Frames-per-second of completed compositor work. Web ticks after renderFrame;
 * native ticks after the RGBA presenter or direct native Session completes.
 * Cached frame skips and dropped frames do not count. Preparation/readback
 * submissions are not complete scene frames and never tick this sampler.
 *
 * Includes sub-scene renders (nested `resolve.ts` calls) and transition
 * previews — every real GPU dispatch counts.
 */
export const compositionSampler = new FpsSampler();

/**
 * Frames-per-second successfully processed by the active ONNX operator
 * (currently `rimeflow-yolov8n` via `wasm_yolo::detect_and_track`).
 *
 * Ticked from the YOLO tracking method every time a real detection
 * (canvas → GPU preprocess → ORT session.run → CPU readback → NMS)
 * resolves. When tracking is idle this reads 0 — no inference is
 * happening. When it diverges DOWN from Preview it means the ORT
 * WebGPU EP session.run is the bottleneck (~30ms steady-state at 4K on
 * an RTX 3050 Ti Ampere → ~14fps ceiling for the tracking overlay).
 * See `apps/web/src/lib/tracking/yolo-tracking-method.ts` for the
 * sole tick site.
 */
export const onnxSampler = new FpsSampler();

let started = false;
let rafId = 0;

/**
 * Start the global rAF loop feeding {@link rafSampler}. Idempotent — safe
 * to call from React StrictMode double-mount or HMR.
 *
 * Runs for the lifetime of the tab. Not tied to any component.
 */
export function startRafSampler(): void {
	if (started) return;
	if (typeof window === "undefined") return;
	started = true;

	const loop = () => {
		rafSampler.tick();
		rafId = requestAnimationFrame(loop);
	};
	rafId = requestAnimationFrame(loop);
}

/**
 * Test-only teardown. Never called from application code.
 */
export function __stopRafSamplerForTests(): void {
	if (!started) return;
	cancelAnimationFrame(rafId);
	started = false;
	rafSampler.reset();
	previewSampler.reset();
	decodingSampler.reset();
	compositionSampler.reset();
	onnxSampler.reset();
}
