"use client";

export * from "./codec-pipeline";
export * from "./codec-buffer-budget";

export type { FrameReadback } from "./readback";
export { normalizeRenderError, RenderFailure } from "./render-error";
export type { RenderErrorCode, RenderErrorContext } from "./render-error";
export {
	normalizeProviderDocument,
	normalizeProviderId,
	normalizeProviderSelections,
} from "./provider-identity";
export type {
	AnyInjectionHandler,
	ClipBoundsContext,
	ClipParamsContext,
	ClipStatusRange,
	ClipStatusSource,
	DecodeOpenContext,
	InjectionHandler,
	InjectionPointId,
	InjectionPointMap,
	InsertClipContext,
	MediaRejectionNotice,
	MediaRejectionRepair,
	MediaRepairResult,
	NormalizeAssetContext,
	RenderFrameContext,
	RenderFramePresentedContext,
	RenderPrepareContext,
	ShaderBindingDecl,
	ShaderRegistration,
	ShaderStage,
	SourceAdmissionContext,
	SourceAdmissionResult,
	SourceReader,
	SurfaceDisposeContext,
	TelemetryExtractContext,
	TelemetryExtractResult,
	TypeDetectContext,
} from "./injection-points";
export {
	CODEC_BACKEND_API_VERSION,
	CodecBackendFailure,
	CODEC_ERROR_CODES,
	isCodecErrorCode,
	isCompatibleCodecProtocol,
	NATIVE_CODEC_PROTOCOL_MAJOR,
	resolveCodecProtocol,
	CodecBackendRouter,
	SPEC_MAX_ENCODE_DIMENSIONS,
} from "./codec-backend";
export type {
	CodecBackendActivationContext,
	CodecBackendExtension,
	CodecBackendId,
	CodecBackendOperation,
	CodecBackendPreference,
	CodecBackendServices,
	CodecCapabilities,
	CodecDecodeSessionRequest,
	CodecDimensions,
	CodecEncodeMaxDimensions,
	CodecEncodeSessionRequest,
	CodecErrorCode,
	CodecExecutionBinding,
	CodecExportVideoCacheRequest,
	CodecExportVideoCacheSession,
	CodecFrameAcquireMode,
	CodecFrameRequest,
	CodecName,
	CodecPreviewClock,
	CodecProtocolDescriptor,
	CodecRenderableFrame,
	CodecRouterSnapshot,
	CodecRouterDiagnostics,
	CodecSelectionState,
	CodecSession,
	CodecSessionFrameLease,
	CodecSessionLease,
	CodecSessionRequest,
	CodecTerminalError,
	CodecTrackLayout,
	CodecVideoCacheService,
	CodecVideoCacheSource,
	CodecVideoCacheTimelineItem,
	DecodeCodecName,
	NativeGpuInterop,
} from "./codec-backend";
export {
	PlaybackScheduler,
	type PlaybackDecodeDemand,
} from "./playback-scheduler";

export {
	CAPABILITY_SCOPES,
	isValidCapabilityId,
	parseCapabilityId,
	validateCapabilityId,
} from "./capability";
export type {
	CapabilityDeclaration,
	CapabilityId,
	CapabilityIdParseResult,
	CapabilityImplementation,
	CapabilityLookup,
	CapabilityMap,
	CapabilityProvider,
	NnCpuInferenceExecutor,
	NnCpuTensor,
	NnInferenceRuntimeProvider,
	NnInferenceSession,
	NnInferenceSessionOptions,
} from "./capability";

export {
	DEFAULT_PUBLIC_PROVIDER_SET,
	DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
	DEFAULT_PUBLIC_PROVIDER_CAPABILITIES,
} from "./default-provider-set";
export type { DefaultProviderEntry } from "./default-provider-set";

export type {
	MlInferenceProvider,
	MlSession,
	MlSessionCreateOptions,
	MlTensor,
} from "./ml-inference";

export type {
	PluginAssetService,
	PluginWasmModule,
	PluginHostServices,
	RimeCutFeatureModule,
	WorkerPluginServices,
} from "./feature-module";
export type {
	AndroidGrantDisposition,
	CompositorService,
	DecodedFrame,
	ExactFrameReader,
	DecodeStrategy,
	DualTrackFrame,
	MediaFormatRegistration,
	MediaPipelineService,
	MediaProbeContext,
	MediaSource,
	PrepareTextureRegistration,
	ProgramPassSubmission,
	NativeGpuProgramStep,
	RollingShutterCorrectionOptions,
	SourceOrientationFrame,
	StabilizerCorrectionOptions,
	StabilizerMode,
	StabilizerService,
	TexturePipelineService,
} from "./pipelines";
export { nullStabilizerService } from "./pipelines";
export {
	TIMELINE_SOURCE_OWNER,
	occurrenceOfSourceInstanceKey,
	sourceInstanceKey,
	sourceOwnerOfInstanceKey,
} from "./pipelines";
export type {
	ManifestValidationResult,
	PluginManifest,
	PluginWasmResource,
	PluginType,
	RimeCutPlatform,
} from "./plugin-manifest";
export {
	isCompatibleApiVersion,
	PLUGIN_API_VERSION,
	pluginManifestSchema,
	RIMECUT_PLATFORMS,
	validatePluginManifest,
} from "./plugin-manifest";

export type {
	MediaDetectionInfo,
	MediaInspectorTab,
	PluginAgentSkill,
	AudioSourceHandler,
	AudioSourceContext,
	AudioSourceReplacement,
	AudioSourceRenderRange,
	AssetThumbnailSampler,
	AssetThumbnailSamplerContext,
	AssetThumbnailPlanContext,
	AssetThumbnailPlan,
	AssetThumbnailSampleContext,
	AssetThumbnailFrame,
	AssetThumbnailVideoSource,
	AssetThumbnailVideoSample,
	PluginToolFactory,
	PluginToolHost,
	PluginToolResult,
	PluginParamDefinition,
	PluginI18nBundle,
	PluginPropertyTab,
	PropertyTabContext,
	CameraViewDirection,
	PluginUI,
	PluginEditorAPI,
	OnlineCalibrationUiState,
	PluginHost,
} from "./types";

export { SamplerNotReadyError } from "./types";

export { PluginHostContext, usePluginHost } from "./host-context";

export {
	usePropertyDraft,
	formatNumberForDisplay,
	getFractionDigitsForStep,
	snapToStep,
} from "./use-property-draft";

export { usePlayheadTicks } from "./use-playhead-ticks";
export { useIsPlaying } from "./use-is-playing";

export {
	EMPTY_PROJECT_PROVIDER_STATE,
	parseProjectProviderState,
	updateProviderLock,
} from "./project-provider";
export type {
	JsonValue,
	ProjectProviderState,
	ProviderConfig,
	ProviderLock,
} from "./project-provider";

export * from "./movement";

export * from "./codec-pairing";
