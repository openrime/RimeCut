//! `rimecut-headless` — portable RimeCut session contract
//! (docs/rimecut-refactor.md §14.3.4).
//!
//! This crate mirrors the TypeScript contract shipped from
//! `@rimecut/api/headless`; every serde-serialisable struct is
//! wire-compatible with its TS counterpart so a `ProjectDocument`
//! authored in the Web adapter round-trips through the CLI or Tauri
//! adapter without transformation.
//!
//! The crate deliberately owns:
//!   - `EngineError` + `EngineErrorCode` — closed error union.
//!   - `ProjectDocument` / `ProjectRevision` / `ProjectPatch` /
//!     `ProjectCommand` — data model.
//!   - `HeadlessEngine` / `HeadlessSession` — async traits.
//!   - `SharedFrameBuffer` + `ReadbackProvider` types —
//!     `runtime.frame.readback/v1` capability (§14.3.5).
//!   - `InMemoryHeadlessEngine` — reference state machine tested
//!     against the same twelve assertions the TS reference impl
//!     passes, so Tauri/CLI hosts have a known-correct baseline.
//!   - `create_timeline_engine` / `TimelineSdkExecutor` — production
//!     timeline composition for native clients and the same core in WASM.
//!
//! It intentionally does NOT own: transport (Tauri `invoke`, CLI
//! process boundary, WebSocket), GPU pipelines, decoder/encoder
//! plumbing. Those live in host adapters and the platform-specific
//! provider crates.

pub const HEADLESS_API_VERSION: &str = "0.5.0";
pub const PROJECT_SCHEMA_VERSION: u32 = 2;

mod canonical_json;
mod edit_history;
mod engine_error;
mod export_job;
mod in_memory;
mod in_process_readback;
mod insert_contract;
mod project_command;
mod project_document;
mod project_file;
pub use project_file::{parse_project_file, serialize_project_file};
mod media_type;
mod project_transaction;
mod provider;
mod provider_identity;
mod readback;
mod session;
mod session_renderer;
mod timeline_command;
mod timeline_runtime;

pub use canonical_json::canonical_json_string;
pub use edit_history::{
    DocumentHistoryEntry, EditHistory, EditHistoryEntry, HistoryEntry, SessionHistoryState,
    EDIT_HISTORY_LIMIT,
};
pub use engine_error::{EngineError, EngineErrorCode, EngineErrorDetail};
pub use export_job::{
    AsyncExportJobDriver, ExportJobAction, ExportJobController, ExportJobDriverFactory, ExportStep,
    ExportStepResult, InMemoryExportJob,
};
pub use in_memory::{InMemoryEngineOptions, InMemoryHeadlessEngine, InMemoryHeadlessSession};
pub use in_process_readback::{
    create_in_process_readback_provider_catalog, InProcessReadbackProvider,
    IN_PROCESS_READBACK_PROVIDER_ID,
};
pub use insert_contract::{
    TimelineInsertCanvasSize, TimelineInsertDefaults, TimelineInsertMediaMetadata,
    TimelineInsertPlacement,
};
pub use media_type::media_type_from_extension;
pub use project_command::{
    ProjectCommand, ProjectCommandFailure, ProjectCommandKind, ProjectCommandResult, ProjectPatch,
    ProjectPatchOp,
};
pub use project_document::{
    fork_project_document, ProjectCanvasSize, ProjectCanvasSizeMode, ProjectDocument,
    ProjectDocumentBundle, ProjectForkIdentity, ProjectHost, ProjectMediaRef, ProjectMediaSource,
    ProjectMetadata, ProjectRenderSettings, ProjectRevision, ProjectSceneRef, ProjectTimeline,
    ProviderSelection, ProviderSet,
};
pub use project_transaction::{
    execute_project_transaction, reapply_project_document_delta,
    validate_project_transaction_payload, CreateMainScene, DocumentChange, DocumentDelta,
    DocumentDeltaDirection, JsonPresence, MetadataUpdates, ProjectTransactionExecution,
    ProjectTransactionHistory, ProjectTransactionOperation, ProjectTransactionPayload,
    ProjectTransactionRejection, SettingsUpdates, PROJECT_TRANSACTION_PAYLOAD_VERSION_LATEST,
};
pub use provider::{
    ProviderAcquireContext, ProviderAcquireFn, ProviderCatalog, ProviderDefinitionDescriptor,
    ProviderLease, ProviderSetLease, ProviderSetRequest,
};
pub use provider_identity::{
    normalize_project_document, normalize_provider_id, normalize_provider_selection,
    normalize_provider_set, ProviderIdentityError,
};
pub use readback::{
    ReadbackCrop, ReadbackPixelFormat, ReadbackProviderCapabilities, ReadbackRequest,
    SharedFrameBuffer, SharedMemoryTransport, SharedMemoryTransportKind, READBACK_CAPABILITY_ID,
};
pub use session::{
    BoxedFuture, CapabilityDescriptor, ExportJob, ExportJobRequest, ExportJobStatus, ExportOutput,
    ExportProgressUpdate, ExportResult, ExportResultStatus, FrameResult, HeadlessEngine,
    HeadlessSession, MediaHandle, MediaSourceDescriptor, MediaSourceKind, OpaqueFrameHandle,
    ProviderResolutionKind, ProviderResolutionReason, RenderSurfaceDescriptor,
    SelectProviderRequest, SessionDescriptor, SessionEvent, SessionLifecycleState, SessionListener,
    SessionOpenOptions, SessionProviderResolution, SessionRenderRequest, SessionRenderResult,
    SubscriptionHandle,
};
pub use session_renderer::SessionRenderDriver;
pub use timeline_command::{
    parse_timeline_edit_command, BookmarkAction, BookmarkUpdates, BoxedEditFuture, EditExecution,
    EffectAction, EffectSpec, MaskAction, MaskSpec, ParamPatchValue, PayloadVersion,
    RippleGapPolicy, SplitRetainSide, Ticks, TimelineAddBookmarkPayload, TimelineAddTrackPayload,
    TimelineAnimationAction, TimelineAnimationDescriptor, TimelineAnimationPasteItem,
    TimelineAnimationPrimitive, TimelineBatchOperation, TimelineBatchPayload, TimelineCommandKind,
    TimelineCurveHandle, TimelineCurvePatch, TimelineCurvePatchItem, TimelineDeletePayload,
    TimelineEditAnimationPayload, TimelineEditBookmarkPayload, TimelineEditCommand,
    TimelineEditEffectPayload, TimelineEditElementAction, TimelineEditElementPayload,
    TimelineEditExecutor, TimelineEditMaskPayload, TimelineEditMovementPayload, TimelineEditResult,
    TimelineEditRetimePayload, TimelineEditRipple, TimelineEditTransitionPayload,
    TimelineElementMediaType, TimelineElementSpec, TimelineEmptyChannelPolicy,
    TimelineInsertPayload, TimelineInterpolation, TimelineKeyMove, TimelineMovePayload,
    TimelineMovementAction, TimelineMovementChannel, TimelineMovementEasing, TimelineMovementKey,
    TimelineMovementPreset, TimelineMovementStartPolicy, TimelineMovementTimingPolicy,
    TimelineOrdinaryPasteItem, TimelineParamValue, TimelinePasteElement, TimelinePastePayload,
    TimelinePasteTrack, TimelineRemoveAnimationPayload, TimelineRemoveEffectPayload,
    TimelineRemoveMaskPayload, TimelineRemoveTrackPayload, TimelineRemoveTransitionPayload,
    TimelineResizeElementRef, TimelineResizePayload, TimelineResizeSide, TimelineRetimeAction,
    TimelineRetimeHandleTimeDomain, TimelineRetimeKeyMove, TimelineRippleDeletePayload,
    TimelineSetAnimationPayload, TimelineSetEffectPayload, TimelineSetElementStatePayload,
    TimelineSetMaskPayload, TimelineSetParamsMode, TimelineSetParamsPayload,
    TimelineSetTrackStatePayload, TimelineSetTransitionPayload, TimelineSpeedCurvePatchItem,
    TimelineSpeedPasteItem, TimelineSplitPayload, TimelineTemplateOverride,
    TimelineTextAnimationConfig, TimelineTextAnimationEntrance, TimelineTextAnimationEntranceType,
    TimelineTextAnimationExit, TimelineTextAnimationExitType, TimelineTextAnimationUnit,
    TimelineToggleSourceAudioPayload, TimelineTrimPayload, TrackPlacement, TrackTypeWire,
    TransitionDurationPolicy, TransitionEditAction, TransitionExistingPolicy,
    TransitionSelectionRef, TransitionSpec, TransitionTarget, TIMELINE_COMMAND_PAYLOAD_VERSION,
    TIMELINE_COMMAND_PROTOCOL_VERSION,
};
pub use timeline_runtime::{create_timeline_engine, TimelineSdkExecutor};
