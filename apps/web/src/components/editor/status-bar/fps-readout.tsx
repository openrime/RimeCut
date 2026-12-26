"use client";

import { useSyncExternalStore } from "react";
import { useT } from "@/lib/i18n";
import {
	rafSampler,
	previewSampler,
	decodingSampler,
	compositionSampler,
	onnxSampler,
} from "@/lib/status-bar/raf-sampler";

function fpsClass(fps: number): string {
	if (fps <= 0) return "text-muted-foreground";
	if (fps >= 55) return "text-muted-foreground";
	if (fps >= 30) return "text-caution";
	return "text-destructive";
}

function fmt(fps: number): string {
	return fps > 0 ? fps.toFixed(1) : "—";
}

/**
 * Class for the ONNX-metric row.
 *
 * Playback FPS reads next to it are 60 Hz targets, so the shared
 * `fpsClass` colors everything below 55 as a warning. NN inference
 * has different practical ceilings — 30fps steady is excellent,
 * 10-20fps is normal for 4K + `session.run` bound — so we use tuned
 * thresholds here to avoid perpetually red-flagging a healthy path.
 */
function onnxFpsClass(fps: number): string {
	if (fps <= 0) return "text-muted-foreground";
	if (fps >= 20) return "text-muted-foreground";
	if (fps >= 10) return "text-caution";
	return "text-destructive";
}

/**
 * Right half of the editor status bar.
 *
 *   rAF 60.0 · Preview 48.3 · Decoder 42.1 · Composition 47.9 · ONNX 20.5 fps
 *
 *   - **rAF** — browser `requestAnimationFrame` callback frequency.
 *   - **Preview** — how often the preview canvas actually got redrawn
 *     (outer `renderer.render()` success rate; skips and throws excluded).
 *   - **Decoder** — WebCodecs frame-output rate across all active video
 *     pipelines (primary track only, so a dual-track panorama pair
 *     counts once). Diverging DOWN from Preview means the decoder is
 *     the bottleneck and rendered frames are reusing a stale VideoFrame.
 *   - **Composition** — how often the WGPU compositor actually
 *     dispatched a `renderFrame` (fingerprint fast-path skips do NOT
 *     count). Diverging DOWN from Preview usually just means the cache
 *     is short-circuiting on identical descriptors — expected while
 *     idle.
 *   - **ONNX** — real detections per second by the active NN operator
 *     (currently `rimeflow-yolov8n` via `wasm_yolo::detect_and_track`).
 *     Reads 0 when tracking isn't running. Ceiling in practice ≈
 *     `1000 / session.run_ms` (~30fps @ 30ms, ~14fps @ 4K on 3050 Ti).
 */
export function FpsReadout() {
	const t = useT("editor");
	const raf = useSyncExternalStore(
		(fn) => rafSampler.subscribe(fn),
		() => rafSampler.getFps(),
		() => 0,
	);
	const preview = useSyncExternalStore(
		(fn) => previewSampler.subscribe(fn),
		() => previewSampler.getFps(),
		() => 0,
	);
	const decoding = useSyncExternalStore(
		(fn) => decodingSampler.subscribe(fn),
		() => decodingSampler.getFps(),
		() => 0,
	);
	const composition = useSyncExternalStore(
		(fn) => compositionSampler.subscribe(fn),
		() => compositionSampler.getFps(),
		() => 0,
	);
	const onnx = useSyncExternalStore(
		(fn) => onnxSampler.subscribe(fn),
		() => onnxSampler.getFps(),
		() => 0,
	);

	return (
		<div className="justify-self-end flex items-center gap-3 whitespace-nowrap tabular-nums">
			<span>
				{t("status_bar.fps.raf")}{" "}
				<span className={fpsClass(raf)}>{fmt(raf)}</span>
			</span>
			<span>
				{t("status_bar.fps.preview")}{" "}
				<span className={fpsClass(preview)}>{fmt(preview)}</span>
			</span>
			<span>
				{t("status_bar.fps.decoder")}{" "}
				<span className={fpsClass(decoding)}>{fmt(decoding)}</span>
			</span>
			<span>
				{t("status_bar.fps.composition")}{" "}
				<span className={fpsClass(composition)}>{fmt(composition)}</span>
			</span>
			<span>
				{t("status_bar.fps.onnx")}{" "}
				<span className={onnxFpsClass(onnx)}>{fmt(onnx)}</span>{" "}
				{t("status_bar.fps.unit")}
			</span>
		</div>
	);
}
