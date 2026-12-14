/**
 * `@rimecut/panorama-contract` — geometry + calibration primitives + the
 * `compute.panorama.stitch/v1` contract that both the Direct and Adaptive
 * stitch providers and the framework consume
 * (docs/rimecut-refactor.md §14.1.3). Kept dependency-free of any stitch
 * implementation so no provider can accidentally reach across into a
 * sibling.
 */

export {
	getCalibration,
	type DualFisheyeCalibration,
	type FisheyeIntrinsics,
} from "./calibration";

export {
	PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
	PANORAMA_SPHERE_SOURCE_PREFIX,
	PANORAMA_OUTPUT_CAMERA_CONTRACT,
	needsFrameCenterCorrections,
	readPanoramaStitchSettings,
} from "./contracts";

export type {
	PanoramaCalibration,
	PanoramaFrameRollingShutter,
	PanoramaProjectionRequest,
	PanoramaRuntimeInitContext,
	PanoramaRuntimeTelemetry,
	PanoramaShaderRegistration,
	PanoramaStitchFrameContext,
	PanoramaStitchPass,
	PanoramaStitchProvider,
	PanoramaProviderSetting,
	PanoramaStitchRuntime,
	PanoramaCalibrationInput,
	PanoramaRenderFrameContext,
	PanoramaRenderFrameResult,
	PanoramaRenderPass,
	PanoramaRenderPlacement,
	PanoramaRenderRollingShutter,
	PanoramaPassClear,
	PanoramaPassCopy,
	PanoramaPassOp,
	PanoramaPassStorageBinding,
	PanoramaPassTarget,
	PanoramaPassTextureBinding,
	PanoramaProgramPassFields,
	PanoramaReadbackSpec,
	PanoramaResourceDecl,
	PanoramaResourceRef,
	PanoramaStorageValue,
	PanoramaStitchPrepareContext,
} from "./contracts";

export {
	clearPanoramaRuntimeTelemetry,
	getPanoramaRuntimeTelemetrySnapshot,
	reportPanoramaRuntimeTelemetry,
	subscribePanoramaRuntimeTelemetry,
} from "./runtime-telemetry";

export { hashPanoramaCalibration } from "./hash";

/** The viewer and sampler share the same source-time intervals before decode. */
export function pickPanoramaThumbnailFrameCount(
	targetFrameCount: number,
): number {
	const clamped = Number.isFinite(targetFrameCount)
		? Math.max(1, Math.floor(targetFrameCount))
		: 1;
	return Math.min(32, clamped);
}

export {
	ONLINE_CALIBRATION_CAPABILITY,
	getEffectivePanoramaCalibration,
	getOriginalPanoramaCalibration,
	getOnlinePanoramaCalibration,
	isDualLensCalibration,
	isOnlineCalibrationSourceSupported,
} from "./online-calibration";
export type {
	CalibrationSamplePlan,
	CalibrationSourceIndex,
	CalibrationFramePair,
	SampledCalibrationSolver,
	OnlineCalibrationProvider,
	OnlineCalibrationProviderContext,
	OnlinePanoramaCalibration,
	OnlineCalibrationRequest,
	OnlineCalibrationResult,
	OnlineCalibrationAdapter,
} from "./online-calibration";

export {
	getPanoramaViewAdapter,
	type PanoramaViewAdapter,
	type Mat3RowMajor,
} from "./view-adapter";
