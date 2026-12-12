// ── Tracking domain types ───────────────────────────────────────────────

export interface TrackingMarker {
	id: string;
	position: { x: number; y: number };
	searchRadius: number;
	patternRadius: number;
	referenceFrame: number;
	color: string;
	locked: boolean;
}

export interface TrackingRegion {
	id: string;
	bbox: { x: number; y: number; width: number; height: number };
	/** Perimeter of the drawn box in ERP tracking space. Rendered as a
	 * polygon so a tilted projection shows the true drawn extent instead of
	 * the widened AABB of `bbox`. `bbox` stays the YOLO/LK seed contract. */
	outline?: { x: number; y: number }[];
	referenceFrame: number;
	motionModel: "translation" | "affine" | "homography";
	color: string;
	locked: boolean;
	label?: string;
}

export interface TrackingFrameResult {
	frame: number;
	position: { x: number; y: number };
	confidence: number;
	isKeyframe: boolean;
}

export interface TrackingData {
	markerId: string;
	algorithmId: string;
	results: TrackingFrameResult[];
	status: "idle" | "tracking" | "done" | "error";
	settings: TrackingSettings;
}

export interface TrackingSettings {
	algorithmId: string;
	direction: "forward" | "backward" | "both";
	confidenceThreshold: number;
	maxFrames: number;
	subpixelPrecision: boolean;
	frameStep: number;
}
