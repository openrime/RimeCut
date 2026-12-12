/**
 * Portable session contract shipped from `@rimecut/api/headless`
 * (docs/rimecut-refactor.md §14.3.1).
 *
 * Every export in this namespace is a pure data type or a versioned
 * interface: no React, no DOM (`File`, `HTMLCanvasElement`,
 * `VideoFrame`), no wgpu/webgpu types, no closures over host memory.
 * That way the contract compiles cleanly in a Web Worker, in the Rust
 * `rimecut-headless` crate consumed from Tauri/CLI, and in any
 * community runtime that speaks structuredClone / JSON.
 *
 * Slice 1 of Phase 2 (§14.3.1) authors only the vocabulary. The
 * session state machine (§14.3.2), the Web/WASM adapter (§14.3.3)
 * and the Tauri/Rust adapter (§14.3.4) implement the behaviour on
 * top of these types in later commits without changing the contract.
 */

export {
	normalizeProviderDocument,
	normalizeProviderId,
	normalizeProviderSelections,
} from "../provider-identity";

export {
	HEADLESS_API_VERSION,
	PROJECT_SCHEMA_VERSION,
} from "./versions";

export type {
	EngineError,
	EngineErrorCode,
	EngineErrorDetail,
} from "./engine-error";
export {
	isEngineErrorCode,
	ENGINE_ERROR_CODES,
} from "./engine-error";
export type {
	MediaSourceDescriptor,
	MediaSourceKind,
	MediaHandle,
	OpaqueFrameHandle,
	FrameResult,
	PortableMediaSource,
} from "./portable-media";
export type {
	ProjectDocument,
	ProjectDocumentBundle,
	ProjectForkIdentity,
	ProjectRevision,
	ProjectMetadata,
	ProjectTimeline,
	ProjectSceneRef,
	ProjectMediaRef,
	ProjectMediaSource,
	ProjectRenderSettings,
	ProjectCanvasSizeMode,
	ProjectCanvasSize,
	ProviderSelection,
	ProviderSet,
} from "./project-document";
export type {
	ProjectCommand,
	ProjectCommandKind,
	ProjectCommandResult,
	ProjectCommandFailure,
	ProjectPatch,
} from "./project-command";
export type {
	ProjectTransactionHistory,
	ProjectSettingsUpdates,
	ProjectMetadataUpdates,
	ProjectTransactionOperation,
	ProjectTransactionPayload,
	ProjectTransactionPayloadVersion,
	DocumentValuePresence,
	GeneratedDocumentChange,
	DocumentDelta,
	ProjectTransactionExecution,
	ProjectTransactionRejection,
	ProjectTransactionOutcome,
	ProjectTransactionExecutor,
	ProjectHistoryState,
} from "./project-transaction";
export {
	PROJECT_TRANSACTION_PAYLOAD_VERSION,
	PROJECT_TRANSACTION_PAYLOAD_VERSIONS,
	parseProjectTransactionPayload,
} from "./project-transaction";
export type {
	TimelineEditCommand,
	TimelineCommandKind,
	TimelineEditResult,
	TimelineElementSpec,
	TimelineParamValue,
	TimelineInsertPayload,
	TimelineInsertPlacement,
	TimelineInsertMediaMetadata,
	TimelineInsertDefaults,
	TimelineTrimPayload,
	TimelineResizePayload,
	TimelineMovePayload,
	TimelineSplitPayload,
	TimelineDeletePayload,
	TimelineRippleDeletePayload,
	TimelinePastePayload,
	TimelinePasteTrack,
	TimelinePasteElement,
	TimelineBatchPayload,
	TimelineBatchOperation,
	TimelineSetTrackStatePayload,
	TimelineAddBookmarkPayload,
	TimelineEditBookmarkPayload,
	TimelineBookmarkUpdates,
	TimelineSetTransitionPayload,
	TimelineRemoveTransitionPayload,
	TimelineSetEffectPayload,
	TimelineRemoveEffectPayload,
	TimelineEditEffectPayload,
	TimelineEffectEditAction,
	TimelinePortableEffect,
	TimelineEffectJson,
	TimelineSetMaskPayload,
	TimelineRemoveMaskPayload,
	TimelineEditMaskPayload,
	TimelineMaskEditAction,
	TimelinePortableMask,
	TimelineMaskJson,
	TimelineSetAnimationPayload,
	TimelineRemoveAnimationPayload,
	TimelineEditRipple,
	TimelineAnimationTargetKind,
	TimelineAnimationCodec,
	TimelineAnimationPrecision,
	TimelineAnimationValue,
	TimelineAnimationDescriptor,
	TimelineCurvePatch,
	TimelineInterpolation,
	TimelineAnimationPrimitive,
	TimelineAnimationAction,
	TimelineAnimationPasteItem,
	TimelineEditAnimationPayload,
	TimelineRetimeAction,
	TimelineEditRetimePayload,
	TimelineMovementEasing,
	TimelineMovementStartPolicy,
	TimelineMovementTimingPolicy,
	TimelineMovementKey,
	TimelineMovementChannel,
	TimelineMovementPreset,
	TimelineMovementAction,
	TimelineEditMovementPayload,
	TimelineTextAnimationEasing,
	TimelineTextAnimationType,
	TimelineTextAnimationExitType,
	TimelineTextAnimationUnit,
	TimelineTextAnimationPhase,
	TimelineTextAnimationEntrance,
	TimelineTextAnimationExit,
	TimelineTextAnimationConfig,
	TimelineEditElementAction,
	TimelineEditElementPayload,
	TimelineSetParamsPayload,
	TimelineSetElementStatePayload,
	TimelineToggleSourceAudioPayload,
	TimelineEditEnvelopeExtras,
	TransitionSpec,
	EffectSpec,
	MaskSpec,
	TimelineEditTransitionPayload,
	TimelineTransitionEditAction,
	TimelineTransitionDurationPolicy,
	TimelineTransitionJson,
	TimelineTransitionSelection,
	TimelineTransitionTarget,
} from "./timeline-command";
export {
	TIMELINE_COMMAND_KINDS,
	TIMELINE_COMMAND_PAYLOAD_VERSION,
	TIMELINE_COMMAND_PROTOCOL_VERSION,
	parseTimelineEditCommand,
} from "./timeline-command";
export type {
	CapabilityDescriptor,
	HeadlessEngine,
	HeadlessSession,
	RenderSurfaceDescriptor,
	SelectProviderRequest,
	SessionLifecycleState,
	SessionDescriptor,
	SessionOpenOptions,
	SessionRenderRequest,
	SessionRenderResult,
	SessionSubscription,
	SessionEvent,
	ExportJob,
	ExportJobRequest,
	ExportJobStatus,
	ExportOutput,
	ExportProgressUpdate,
	ExportResult,
} from "./session";

export {
	READBACK_CAPABILITY_ID,
	READBACK_PIXEL_FORMATS,
} from "./readback";
export type {
	ReadbackPixelFormat,
	ReadbackProvider,
	ReadbackProviderCapabilities,
	ReadbackRequest,
	SharedFrameBuffer,
	SharedMemoryTransport,
	SharedMemoryTransportKind,
} from "./readback";

// Legacy passthrough — kept while headless.ts callers migrate to the
// dedicated types. Both re-exports come straight from the base map so
// nothing else has to change import paths this slice.
export type {
	CapabilityDeclaration,
	CapabilityId,
	CapabilityLookup,
	CapabilityProvider,
} from "../capability";
export type { PluginManifest, RimeCutPlatform } from "../plugin-manifest";
