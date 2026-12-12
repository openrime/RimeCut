export type GpsTimeBase = "source-video" | "unix";

export type FrameTimestampAnchor =
	| "readout-start"
	| "readout-center"
	| "readout-end";

export interface MediaTelemetry {
	cameraBrand?: string;
	cameraModel?: string;
	imu?: ImuSample[];
	quaternions?: QuaternionSample[];
	/** Device-computed smoothing target orientation. */
	stabilizationTargets?: QuaternionSample[];
	/** Verified [source PTS, frame capture time] pairs in microseconds. */
	deviceFrameTimes?: [number, number][];
	/** Absent in legacy metadata or when device replay is inapplicable. */
	deviceFrameTimingStatus?: "verified-identity" | "mapped" | "unavailable";
	/** Device-computed integrated/current orientation. */
	currentOrientations?: QuaternionSample[];
	frameExposure?: FrameExposure[];
	magnetometer?: MagnetometerSample[];
	gps?: GpsPoint[];
	/**
	 * Effective GPS sampling rate in Hz, derived from the raw stream's
	 * timestamp deltas at parse time. Used as a reference rate and fallback
	 * when explicit sample timestamp arrays are not available.
	 * `undefined` when the source stream had fewer than 2 samples.
	 */
	gpsSamplingRateHz?: number;
	/**
	 * GNSS time domain base marker: 'source-video' indicates timestamps
	 * are relative to video timeline start (source offset preserved).
	 * 'unix' or undefined preserves legacy epoch first-point behavior.
	 */
	gpsTimeBase?: GpsTimeBase;
	exposure?: ExposureSample[];
	lens?: LensConfig;
	frameReadoutTime?: number;
	/** IMU 轴系字符串 (gyroflow 风格 "XYZ"/"yxZ"/...);已由 telemetry-parser 归一化。 */
	imuOrientation?: string;
	/** 机内防抖模式名称(如 "RockSteady"、"HyperSmooth"),未启用时为 undefined。 */
	inCameraStabilizer?: string;
	/** Dual-lens calibration for panoramic cameras (from telemetry). */
	dualLensCalibration?: DualLensCalibration;
}

export interface ImuSample {
	timestamp_us: number;
	gyro: [number, number, number];
	accel: [number, number, number];
}

export interface QuaternionSample {
	timestamp_us: number;
	w: number;
	x: number;
	y: number;
	z: number;
}

export interface MagnetometerSample {
	timestamp_us: number;
	mag: [number, number, number];
}

export interface FrameExposure {
	timestamp_us: number;
	frame_index: number;
	exposure_time_ms: number;
	iso: number;
}

export interface GpsPoint {
	timestamp_us: number;
	lat: number;
	lon: number;
	alt: number;
	speed?: number;
	/**
	 * Positional Dilution of Precision when the source emits it (GoPro
	 * GPS9 only, so far). Lower = better; typical driving-quality fix
	 * is < 5, precision surveying < 2. Undefined when unknown.
	 */
	dop?: number;
	/**
	 * `true` when the GPS receiver had a 2D/3D fix. Rows with
	 * `isAcquired === false` still occupy their video-timeline slot —
	 * downstream marker code should skip to the nearest acquired
	 * neighbour when displaying an unlocked row.
	 */
	isAcquired?: boolean;
}

export interface ExposureSample {
	timestamp_us: number;
	iso?: number;
	shutterSpeed?: number;
	whiteBalance?: number;
}

export interface LensConfig {
	cameraMatrix: [number, number, number, number];
	distortionCoeffs: number[];
	calibWidth: number;
	calibHeight: number;
}

export interface PerLensCalibration {
	fx: number;
	fy: number;
	cx: number;
	cy: number;
	/** MEI omnidirectional parameter. 0 if not applicable. */
	xi: number;
	/** Double Sphere alpha. Present only for Double Sphere calibration. */
	alpha?: number;
	radialDistortion: number[];
	tangentialDistortion: number[];
	calibWidth: number;
	calibHeight: number;
}

export interface DualLensCalibration {
	/** Normalized omni-radtan-pro records in INSV calibration record order. */
	insvOmniV6?: readonly {
		cropSize?: readonly [number, number];
		focal: readonly [number, number];
		center: readonly [number, number];
		anglesDeg: readonly [number, number, number];
		xi: number;
		distortion: readonly number[];
	}[];
	/** Projection encoded by the source calibration track. */
	projectionModel: "equidistant" | "mei" | "double-sphere";
	primary: PerLensCalibration;
	secondary: PerLensCalibration;
	/** Quaternion (w, x, y, z). Pure mounting misalignment, no 180° flip. */
	secondaryToPrimaryQ: [number, number, number, number];
	/** Absolute world-to-camera rotations for projection models that need both lens poses. */
	primaryWorldToCameraQ?: [number, number, number, number];
	secondaryWorldToCameraQ?: [number, number, number, number];
	/**
	 * False when the source metadata changes calibration between frames. A
	 * static coordinate snapshot cannot describe such a source.
	 */
	coordinateFingerprintStatic?: boolean;
	/** Reference-to-camera translations in the source length unit. Never inferred. */
	primaryWorldToCameraT?: [number, number, number];
	secondaryWorldToCameraT?: [number, number, number];
	/** Production projection poses, separate from physical reference poses. */
	projectionRotations?: {
		primary: [number, number, number, number];
		secondary: [number, number, number, number];
	};
	/** Optional device or format-specific stabilization target orientation basis quaternion (w, x, y, z). */
	targetBasis?: [number, number, number, number];
}
