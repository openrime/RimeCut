import type {
	FrameTimestampAnchor,
	GpsTimeBase,
	MediaTelemetry,
} from "./types";

/**
 * Single public surface for the Rust-owned native media policy: frame
 * validity/quantized PTS/sample index, explicit dual-track identity, and
 * gyro/GPS metadata aggregation.
 *
 * The hot path is synchronous. `rimecut-wasm` is pulled in once through
 * {@link initializeNativeMediaPolicy} at the media-open boundary; every
 * frame afterwards calls the getters below without an `await`. The getters
 * never invent policy in TypeScript — an uninitialized call is a program
 * error, not a fallback.
 */

export interface NativeMediaFramePolicyRequest {
	requestedTimeSeconds: number;
	frameRate: number;
	cachedFrameTimestampSeconds?: number;
	cachedFrameDurationSeconds?: number;
}

export interface NativeMediaFramePolicy {
	requestedTimeSeconds: number;
	quantizedTimeSeconds: number;
	durationSeconds: number;
	sampleIndex: number;
	valid: boolean;
	coverageEndSeconds: number | null;
}

export interface NativeTrackIdentityRequest {
	mediaId: string;
	nativeMediaId: string;
	trackCount: number;
	trackIndex: number;
}

export interface NativeTrackIdentity {
	mediaId: string;
	nativeMediaId: string;
	decoderMediaId: string;
	trackIndex: number;
}

export interface GyroSyncDefaults {
	defaultSyncOffsetMs: number;
	syncVideoTrack: 0 | 1;
}

export interface GyroMetadataRequest {
	telemetry: MediaTelemetry;
	name: string;
	mediaId: string;
	width: number;
	height: number;
	fallbackFrameReadoutTime?: number;
}

export interface GpsMetadataRequest {
	telemetry: MediaTelemetry;
	mediaId: string;
}

export interface GyroPolicyMetadata {
	frameTimestampAnchor?: FrameTimestampAnchor;
	hasImu: boolean;
	hasQuaternions: boolean;
	hasCurrentOrientations: boolean;
	hasStabilizationTargets: boolean;
	defaultSyncOffsetMs: number;
	syncVideoTrack: 0 | 1;
	sampleRate: number;
	sampleCount: number;
	imuDataRef: string;
	lensProfile?: unknown;
	cameraModel?: unknown;
	videoWidth: number;
	videoHeight: number;
	imuOrientation?: unknown;
	frameReadoutTime?: number;
	frameReadoutDirection: string;
	inCameraStabilizer?: unknown;
	dualLensCalibration?: unknown;
}

export interface GpsPolicyMetadata {
	hasGps: boolean;
	hasQuaternions: boolean;
	sampleCount: number;
	sampleRate: number;
	bbox: { minLat: number; maxLat: number; minLon: number; maxLon: number };
	durationSec: number;
	cameraModel?: unknown;
	gpsDataRef: string;
	gpsTimeBase?: GpsTimeBase;
}

interface NativePolicyWasm {
	nativeMediaFramePolicyJson: (request: string) => string | undefined;
	nativeVideoTrackIdentityJson: (request: string) => string | undefined;
	gyroSyncDefaultsJson: (name: string) => string;
	buildGyroMetadataJson: (request: string) => string | undefined;
	buildGpsMetadataJson: (request: string) => string | undefined;
}

function isNativePolicyWasm(value: unknown): value is NativePolicyWasm {
	if (typeof value !== "object" || value === null) return false;
	return (
		typeof Reflect.get(value, "nativeMediaFramePolicyJson") === "function" &&
		typeof Reflect.get(value, "nativeVideoTrackIdentityJson") === "function" &&
		typeof Reflect.get(value, "gyroSyncDefaultsJson") === "function" &&
		typeof Reflect.get(value, "buildGyroMetadataJson") === "function" &&
		typeof Reflect.get(value, "buildGpsMetadataJson") === "function"
	);
}

let policyWasm: NativePolicyWasm | null = null;
let initialization: Promise<void> | null = null;

/**
 * Loads the Rust policy module exactly once. Await this at the media-open
 * boundary (or any other one-time setup), never per frame.
 */
export function initializeNativeMediaPolicy(): Promise<void> {
	initialization ??= import("rimecut-wasm").then((wasm) => {
		if (!isNativePolicyWasm(wasm)) {
			throw new Error(
				"rimecut-wasm does not expose the native media policy API",
			);
		}
		policyWasm = wasm;
	});
	return initialization;
}

function requirePolicyWasm(): NativePolicyWasm {
	if (policyWasm === null) {
		throw new Error(
			"[media-telemetry] native media policy is not initialized; await initializeNativeMediaPolicy() during media open",
		);
	}
	return policyWasm;
}

function parseJson<T>(json: string | undefined): T | undefined {
	return json === undefined ? undefined : (JSON.parse(json) as T);
}

export function getNativeMediaFramePolicy(
	request: NativeMediaFramePolicyRequest,
): NativeMediaFramePolicy | undefined {
	return parseJson<NativeMediaFramePolicy>(
		requirePolicyWasm().nativeMediaFramePolicyJson(JSON.stringify(request)),
	);
}

export function getNativeTrackIdentity(
	request: NativeTrackIdentityRequest,
): NativeTrackIdentity | undefined {
	return parseJson<NativeTrackIdentity>(
		requirePolicyWasm().nativeVideoTrackIdentityJson(JSON.stringify(request)),
	);
}

export function getGyroSyncDefaults(name: string): GyroSyncDefaults {
	return JSON.parse(
		requirePolicyWasm().gyroSyncDefaultsJson(name),
	) as GyroSyncDefaults;
}

export function getGyroMetadata(
	request: GyroMetadataRequest,
): GyroPolicyMetadata | undefined {
	return parseJson<GyroPolicyMetadata>(
		requirePolicyWasm().buildGyroMetadataJson(JSON.stringify(request)),
	);
}

export function getGpsMetadata(
	request: GpsMetadataRequest,
): GpsPolicyMetadata | undefined {
	return parseJson<GpsPolicyMetadata>(
		requirePolicyWasm().buildGpsMetadataJson(JSON.stringify(request)),
	);
}
