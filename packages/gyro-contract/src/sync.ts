import type { GyroStabilizerRuntimeParams } from "./index";
import type { MediaSource, TexturePipelineService } from "@rimecut/api";
import type {
	DualLensCalibration,
	FrameTimestampAnchor,
	VideoFrameTimes,
} from "@rimecut/media-telemetry";

export interface GyroSyncInput {
	assetId: string;
	source: MediaSource;
	durationSeconds: number;
	fps: number;
	readoutTimeMs: number;
	frameTimestampAnchor?: FrameTimestampAnchor;
	videoFrameTimesUs?: VideoFrameTimes;
	initialOffsetMs: number;
	readoutDirection?: GyroStabilizerRuntimeParams["frameReadoutDirection"];
	/** Pose track selected in the editor. Method 100 is recorded device replay. */
	fusion?: Pick<
		GyroStabilizerRuntimeParams,
		"mode" | "fusionMethod" | "gravityAssist"
	>;
	allowClockDrift?: boolean;
	videoTrack: 0 | 1;
	calibration?: DualLensCalibration;
	texture: TexturePipelineService;
	hasImu: boolean;
	imuTimestampsVideoRelative: boolean;
}

export interface GyroSyncProvider {
	estimate(input: GyroSyncInput): Promise<StabilizerSyncResult>;
	estimateReadout?(input: GyroSyncInput): Promise<StabilizerReadoutResult>;
}

export interface SyncCurvePoint {
	timestampMs: number;
	optical: number;
	imuBefore: number;
	imuAfter: number;
	window: number;
}

export interface SyncCostPoint {
	offsetMs: number;
	cost: number;
	window: number;
}

export interface StabilizerSyncResult {
	/** Absolute offset in the source video timebase, in ms. */
	offsetMs: number;
	/** Raw gyro alignment, before changing the pose track used for rendering. */
	rawOffsetMs?: number;
	/** Result on independent optical windows, in UI milliseconds. */
	holdoutOffsetMs?: number;
	/** First source IMU timestamp relative to video time zero. */
	timeOriginMs: number;
	cost: number;
	improvement: number;
	margin: number;
	/** Offset in the rebased Gyroflow/GCSV timebase. */
	totalOffsetMs: number;
	samples: number;
	syncPoints: number;
	beforeOffsetMs: number;
	curve: SyncCurvePoint[];
	costCurve: SyncCostPoint[];
	windowOffsetsMs: number[];
	clockDriftPpm: number;
	motionSignature: string;
	frameSignature: string;
}

export interface StabilizerReadoutResult extends StabilizerSyncResult {
	readoutTimeMs: number;
	holdoutReadoutTimeMs: number;
	readoutSupportMs: readonly [number, number];
	readoutProfile: readonly {
		readoutTimeMs: number;
		offsetMs: number;
		cost: number;
	}[];
}

declare module "@rimecut/api" {
	interface CapabilityMap {
		"compute.gyro.sync/v1": GyroSyncProvider;
	}
}
