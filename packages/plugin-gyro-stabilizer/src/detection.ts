import {
	extractTelemetry,
	findLensPreset,
	getGyroMetadata,
	getGyroSyncDefaults,
	initializeNativeMediaPolicy,
	storeTelemetry,
} from "@rimecut/media-telemetry";
import type { MediaDetectionInfo } from "@rimecut/api";
import type { GyroMetadata } from "@rimecut/gyro-engine-wasm";

export async function gyroSyncDefaults(name: string) {
	await initializeNativeMediaPolicy();
	return getGyroSyncDefaults(name);
}

export async function detectGyroTrack(
	info: MediaDetectionInfo,
): Promise<GyroMetadata | undefined> {
	if (info.mediaType !== "video" || !info.file) {
		return undefined;
	}

	const telemetry = await extractTelemetry(info.file);
	if (!telemetry) {
		return undefined;
	}

	const preset = findLensPreset(telemetry.cameraModel, info.width, info.height);
	await initializeNativeMediaPolicy();
	const policy = getGyroMetadata({
		telemetry,
		name: info.file.name,
		mediaId: info.id,
		width: info.width,
		height: info.height,
		fallbackFrameReadoutTime: preset?.frameReadoutTime,
	});
	if (!policy) return undefined;
	const readout = policy.frameReadoutDirection;
	const frameReadoutDirection =
		readout === "top-to-bottom" ||
		readout === "bottom-to-top" ||
		readout === "left-to-right" ||
		readout === "right-to-left"
			? readout
			: undefined;

	try {
		await storeTelemetry(info.id, telemetry);
	} catch (err) {
		console.warn(
			"[gyro-stabilizer] Failed to store telemetry, continuing:",
			err,
		);
	}

	return {
		hasImu: policy.hasImu,
		hasQuaternions: policy.hasQuaternions,
		hasCurrentOrientations: policy.hasCurrentOrientations,
		hasStabilizationTargets: policy.hasStabilizationTargets,
		sampleRate: policy.sampleRate,
		sampleCount: policy.sampleCount,
		imuDataRef: policy.imuDataRef,
		lensProfile: telemetry.lens,
		cameraModel: telemetry.cameraModel,
		videoWidth: info.width,
		videoHeight: info.height,
		imuOrientation: telemetry.imuOrientation,
		...(policy.frameReadoutTime !== undefined && {
			frameReadoutTime: policy.frameReadoutTime,
		}),
		frameReadoutDirection,
		inCameraStabilizer: telemetry.inCameraStabilizer,
		dualLensCalibration: telemetry.dualLensCalibration,
		defaultSyncOffsetMs: policy.defaultSyncOffsetMs,
		syncVideoTrack: policy.syncVideoTrack,
		...(policy.frameTimestampAnchor !== undefined && {
			frameTimestampAnchor: policy.frameTimestampAnchor,
		}),
	};
}
