import type {
	LensConfig,
	DualLensCalibration,
	VideoFrameTimes,
	FrameTimestampAnchor,
} from "@rimecut/media-telemetry";

// Raw engine camera axes are right/up/back; its gravity reference is Z-up.
// Rx(90°) maps an upright camera into that reference. Convert the two bases
// independently; ORIO has already been applied to the input vectors.
export const GYROFLOW_SOURCE_FRAME = {
	referenceToNed: [0, Math.SQRT1_2, Math.SQRT1_2, 0],
	bodyFromFrd: [-0.5, -0.5, -0.5, 0.5],
} as const;

export interface GyroMetadata {
	hasImu: boolean;
	hasQuaternions: boolean;
	hasCurrentOrientations?: boolean;
	hasStabilizationTargets?: boolean;
	sampleRate: number;
	sampleCount: number;
	imuDataRef: string;
	lensProfile?: LensConfig;
	cameraModel?: string;
	videoWidth?: number;
	videoHeight?: number;
	/** Empirical reset/search default for this source format, in milliseconds. */
	defaultSyncOffsetMs?: number;
	/** Container video track used by optical Auto Sync. */
	syncVideoTrack?: 0 | 1;
	/** Absent in older projects or when the format's readout phase is unknown. */
	frameTimestampAnchor?: FrameTimestampAnchor;
	/** IMU 轴系字符串 (gyroflow 风格 "XYZ"/"yxZ"/...)，无值时按 "XYZ" 处理。 */
	imuOrientation?: string;
	/** Raw IMU timestamps already use the source video's clock, including signed preroll/delay. */
	imuTimestampsVideoRelative?: boolean;
	/** Primary video presentation timestamps on the source clock. */
	videoFrameTimesUs?: VideoFrameTimes;
	/** Positive rolling-shutter readout duration in milliseconds. */
	frameReadoutTime?: number;
	/** Readout order decoded from Gyroflow's packed signed duration. */
	frameReadoutDirection?: FrameReadoutDirection;
	/** 机内防抖模式名称，如 "RockSteady"、"HyperSmooth"。有值时不应启用软件防抖。 */
	inCameraStabilizer?: string;
	/** Dual-lens calibration for panoramic cameras, passed through to panorama plugin. */
	dualLensCalibration?: DualLensCalibration;
}

export type FrameReadoutDirection =
	| "top-to-bottom"
	| "bottom-to-top"
	| "left-to-right"
	| "right-to-left";

export interface StabilizationParams {
	enabled: boolean;
	/** Stable ID from the selected provider catalog. */
	fusionMethod: string;
	gravityAssist: boolean;
	smoothingMethod: string;
	panoramic?: boolean;
	smoothness: number;
	perAxis: boolean;
	smoothnessPitch: number;
	smoothnessYaw: number;
	smoothnessRoll: number;
	horizonLock: number;
	horizonRoll: number;
	fixedRoll: number;
	fixedPitch: number;
	fixedYaw: number;
	fov: number;
	lensCorrectionAmount: number;
	rollingShutterEnabled: boolean;
	frameReadoutTime: number;
	frameReadoutDirection: FrameReadoutDirection;
	/** Residual correction after the source IMU time origin has been restored, in ms. */
	syncOffset: number;
}
