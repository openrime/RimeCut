export interface TrackedPoint {
	x: number;
	y: number;
	status: number;
	error: number;
}

export interface TrackingMethodResult {
	frame: number;
	time: number;
	points: TrackedPoint[];
	bbox?: [number, number, number, number];
	classLabel?: string;
	trackId?: number;
}

/**
 * Per-frame raw output emitted by low-level `PlaybackTracker` /
 * tracker-service implementations before it is normalised into a
 * `TrackingMethodResult` (which carries the same shape today).
 * Kept as its own alias so provider packages can name it explicitly
 * without depending on the higher-level TrackingMethod entry point.
 */
export interface TrackingFrameResult {
	frame: number;
	time: number;
	points: TrackedPoint[];
	/** Present when the tracker is bbox-based (YOLO). Normalized 0..1
	 * source-space coordinates: [x1, y1, x2, y2]. */
	bbox?: [number, number, number, number];
	/** Present when the tracker knows a class label (YOLO). */
	classLabel?: string;
	/** Present when the tracker has a stable id across frames (ByteTrack). */
	trackId?: number;
}

export interface TrackingMethodConfig {
	canvasWidth: number;
	canvasHeight: number;
	getFrame: () => { frame: number; time: number };
	getSourceFrame: () =>
		| CanvasImageSource
		| null
		| Promise<CanvasImageSource | null>;
	/** True when the active media is panoramic (equirectangular). Native
	 * custom-tracking uses this to select the 2D vs panoramic detector. */
	panoramic?: boolean;
}

export interface TrackingMethod {
	readonly kind: "per-marker" | "shared";
	init(config: TrackingMethodConfig): Promise<void>;
	startTracking(
		markerId: string,
		position: { x: number; y: number },
	): Promise<void>;
	stopTracking(markerId: string): void;
	consumeResult(markerId: string): TrackingMethodResult | null;
	tick(): Promise<void>;
	dispose(): void;
}
