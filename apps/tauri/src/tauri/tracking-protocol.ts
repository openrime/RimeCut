export interface NativeTrackedBox {
	track_id: number;
	class_id: number;
	score: number;
	bbox: [number, number, number, number];
}

export interface TrackingFramePayload {
	rgba: number[];
	width: number;
	height: number;
	timestamp: number;
}

export interface TrackingResolvedBackend {
	backendKind: string;
	accelerator?: string;
	modelVersion?: string;
	artifactId?: string;
	artifactSha256?: string;
	runtimeVersion?: string;
}

export interface TrackingInitFailure {
	code: string;
	stage: string;
	message: string;
	attemptedBackend: string;
}

export type TrackingInitOutcome =
	| { kind: "ready"; resolvedBackend: TrackingResolvedBackend }
	| { kind: "useWebFallback"; failure: TrackingInitFailure };

export interface TrackingCommandMap {
	tracker_initialize_v2: {
		output: TrackingInitOutcome;
	};
	tracker_init: {
		output: string;
	};
	tracker_detect_rgba: {
		payload: TrackingFramePayload;
		output: NativeTrackedBox[];
	};
	tracker_reset: {
		output: null;
	};
	tracker_release: {
		output: null;
	};
}
