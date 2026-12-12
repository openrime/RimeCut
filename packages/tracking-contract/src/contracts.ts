/**
 * Public tracking capability contracts published by @rimecut/plugin-tracking.
 * The framework consumes provider implementations through these stable seams.
 * Phase 0.3 (docs/rimecut-refactor.md §5.1, §6.4, §14.1.5) splits motion
 * tracking into two independently-declarable capabilities:
 *
 *   - `compute.tracking.detect/v1` — per-frame object detection: input
 *     video frame, output list of bounding boxes with optional class label
 *     and confidence.
 *   - `compute.tracking.track/v1`  — cross-frame association / point
 *     following: seed with a bbox or point, step per frame, receive
 *     updated position and confidence.
 *
 * The framework CONSUMES both capabilities (declared via
 * `requiresCapabilities` in this package's manifest). Phase 0 keeps the
 * actual algorithms in `apps/web/src/lib/tracking/` (Lucas–Kanade + YOLO
 * variants); Phase 0.5 will lift them into external `provider-tracking`
 * and `provider-tracking-<model>` packages (docs §14.2.3 / §14.2.6) without
 * changing the framework's call site.
 *
 * A single provider MAY implement both capabilities (e.g. YOLO+ByteTrack
 * ships detect and track together) — its manifest lists each separately.
 * Consumers correlate a detect result with a track step by the shared
 * `targetId` string; Phase 0 does not yet introduce a cross-provider
 * handle.
 */

/** Axis-aligned bounding box in normalized canvas coordinates ([0, 1]). */
export interface TrackingBBox {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** Single tracked point in normalized canvas coordinates. */
export interface TrackingPoint {
	readonly x: number;
	readonly y: number;
	/** Provider-defined status (e.g. 1=tracked, 0=lost); 0..255. */
	readonly status: number;
	/** Provider-defined residual/error (higher = worse); NaN when unset. */
	readonly error: number;
}

/** Coordinate space represented by a tracking frame's normalized points. */
export type TrackingCoordinateSpace = "preview" | "stabilized-erp";

/**
 * Frame delivery contract shared by detect + track calls. The
 * `CanvasImageSource` is the source-of-truth image and MUST be safe to
 * sample synchronously by the provider (typically an `HTMLVideoElement`,
 * `ImageBitmap`, `OffscreenCanvas`, or `VideoFrame`).
 *
 * `generation` isolates provider sessions: results from an older generation
 * MUST NOT be applied after media/provider/target identity changes.
 * `sourcePtsUs` is present only when the producer has the decoded source PTS;
 * callers MUST NOT substitute timeline time for it.
 */
export interface TrackingFrameInput {
	readonly source: CanvasImageSource;
	readonly frame: number;
	readonly time: number;
	readonly sourcePtsUs?: number;
	readonly generation: number;
	readonly coordinateSpace: TrackingCoordinateSpace;
	readonly canvasWidth: number;
	readonly canvasHeight: number;
	readonly panoramic?: boolean;
}
/** One detected object in normalized frame coordinates. */
export interface TrackingDetection {
	readonly bbox: TrackingBBox;
	readonly classLabel?: string;
	readonly confidence: number;
	/**
	 * Provider-supplied cross-frame association id when the detector runs a
	 * built-in tracker (YOLO+ByteTrack). Absent for stateless detectors —
	 * a separate `TrackerProvider` must be composed to obtain track ids.
	 */
	readonly trackId?: number;
}

/** Detector output for one frame. */
export interface TrackingDetectResult {
	readonly frame: number;
	readonly time: number;
	readonly detections: readonly TrackingDetection[];
}

/**
 * Initialization options for a detector. `model` is the manifest-selected
 * model id (matches `supportedModels`); `assetService` grants read access
 * to the provider package's `dist/` tree for weight files.
 */
export interface TrackingDetectorInit {
	readonly model: string;
	readonly assetService: {
		read(relativePath: string): Promise<ArrayBuffer>;
	};
}

/**
 * `compute.tracking.detect/v1` — stateless-per-call object detector.
 * A detector is *loaded* once (`init`), then produces detections for
 * arbitrary frames until `dispose`.
 */
export interface TrackingDetectorProvider {
	/** Model ids this provider recognises (Phase 0 examples: `yolov8n`, `yolov8n-panoramic`). */
	readonly supportedModels: readonly string[];
	init(options: TrackingDetectorInit): Promise<void>;
	detect(request: TrackingFrameInput): Promise<TrackingDetectResult>;
	dispose(): void;
}

/** Seed for a new tracked target. Either a bbox (region trackers) or a point (feature trackers). */
export interface TrackerSeed {
	readonly targetId: string;
	readonly bbox?: TrackingBBox;
	readonly point?: { readonly x: number; readonly y: number };
}

/** Per-step tracker output for one target. */
export interface TrackerUpdate {
	readonly targetId: string;
	readonly frame: number;
	readonly time: number;
	readonly bbox?: TrackingBBox;
	readonly points?: readonly TrackingPoint[];
	readonly confidence: number;
	/** True when the tracker gave up on this target this frame. */
	readonly lost: boolean;
	/** Present when the tracker knows a class label (YOLO detector classes). */
	readonly classLabel?: string;
}

export interface TrackerInit {
	/** Algorithm id (Phase 0 examples: `lk` = Lucas–Kanade, `bytetrack`, `custom`). */
	readonly algorithm: string;
	readonly canvasWidth: number;
	readonly canvasHeight: number;
}

/**
 * `compute.tracking.track/v1` — stateful cross-frame tracker.
 * Targets are added by seed and updated by stepping frames. A single
 * tracker instance holds every active target for one session.
 */
export interface TrackingMethodMenuOption {
	readonly algorithmId: string;
	readonly label: string;
	readonly targetKind: "point" | "region";
}

export interface TrackerProvider {
	/** Algorithm ids this provider recognises. */
	readonly supportedAlgorithms: readonly string[];
	/** Provider-owned entries shown in the tracking algorithm menu. */
	readonly menuOptions?: readonly TrackingMethodMenuOption[];
	init(options: TrackerInit): Promise<void>;
	addTarget(seed: TrackerSeed): Promise<void>;
	removeTarget(targetId: string): void;
	step(request: TrackingFrameInput): Promise<readonly TrackerUpdate[]>;
	dispose(): void;
}

import type { CapabilityMap as ApiCapabilityMap } from "@rimecut/api";

declare module "@rimecut/api" {
	interface CapabilityMap {
		"compute.tracking.detect/v1": TrackingDetectorProvider;
		"compute.tracking.track/v1": TrackerProvider;
	}
}
