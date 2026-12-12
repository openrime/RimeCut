//! Session traits + portable media descriptors.

use crate::engine_error::{EngineError, EngineErrorCode};
use crate::project_command::{ProjectCommand, ProjectCommandResult, ProjectPatch};
use crate::project_document::{ProjectDocument, ProjectRevision, ProviderSet};
use crate::timeline_command::{TimelineEditCommand, TimelineEditResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

// `pub type BoxedFuture` below is stated bare (Future / Pin) per prelude rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SessionLifecycleState {
    Created,
    Initializing,
    Ready,
    Rendering,
    Exporting,
    Disposing,
    Disposed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CapabilityDescriptor {
    pub capability: String,
    pub providers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelectProviderRequest {
    pub capability: String,
    pub selection: crate::project_document::ProviderSelection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderResolutionKind {
    Resolved,
    Fallback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderResolutionReason {
    Unavailable,
    Incompatible,
    AcquireFailed,
    ActivationFailed,
}

/// Catalog provider-set decision for a session, mirroring the optional
/// `providerResolution` object in `@rimecut/api/headless`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionProviderResolution {
    pub kind: ProviderResolutionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<ProviderResolutionReason>,
    /// Capability id → live provider id from the current leases.
    pub providers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionDescriptor {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    pub state: SessionLifecycleState,
    #[serde(rename = "projectId")]
    pub project_id: String,
    pub revision: ProjectRevision,
    pub providers: ProviderSet,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "providerResolution"
    )]
    pub provider_resolution: Option<SessionProviderResolution>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RenderSurfaceDescriptor {
    #[serde(rename = "surfaceId")]
    pub surface_id: String,
    pub kind: String,
    pub width: u32,
    pub height: u32,
    pub version: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MediaSourceKind {
    Pool,
    NativePath,
    AppContainerPath,
    ContentUri,
    RemoteUrl,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaSourceDescriptor {
    #[serde(rename = "mediaId")]
    pub media_id: String,
    pub kind: MediaSourceKind,
    pub locator: String,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "mimeType")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MediaHandle {
    #[serde(rename = "mediaId")]
    pub media_id: String,
    #[serde(rename = "descriptorVersion")]
    pub descriptor_version: u32,
}

/// Handle to a decoded frame owned by the session. The concrete
/// GPU/CPU resource lives on the host side; the `frame_id` is an
/// opaque token the host resolves back to a Metal / D3D11 / D3D12 /
/// AHardwareBuffer / Vulkan handle inside its own process.
///
/// IPC BOUNDARY CONSTRAINT: this handle NEVER carries pixel bytes.
/// Pixel matrices, CPU readbacks and encoded bitstreams MUST NOT be
/// serialised here or in `FrameResult::diagnostics`. Consumers that
/// need pixel data go through a dedicated capability (e.g. a
/// `readback` op on `runtime.media.codec/v1`) that returns a
/// shared-memory handle rather than a JSON blob. The Tauri host
/// enforces this with a byte-quota guard around every headless
/// command.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpaqueFrameHandle {
    #[serde(rename = "frameId")]
    pub frame_id: String,
    #[serde(rename = "ownerProviderId")]
    pub owner_provider_id: String,
    #[serde(rename = "handleKind")]
    pub handle_kind: String,
    #[serde(rename = "handleVersion")]
    pub handle_version: u32,
    pub width: u32,
    pub height: u32,
    #[serde(rename = "ptsMicroseconds")]
    pub pts_us: i64,
    #[serde(rename = "sampleIndex")]
    pub sample_index: u64,
    #[serde(rename = "lifetimeToken")]
    pub lifetime_token: String,
    #[serde(rename = "compatibleCapabilities")]
    pub compatible_capabilities: Vec<String>,
    #[serde(rename = "gpuInterop")]
    pub gpu_interop: String,
}

/// Provider-authored diagnostics MUST be small and data-only.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrameResult {
    pub handle: OpaqueFrameHandle,
    pub capability: String,
    #[serde(rename = "providerId")]
    pub provider_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionOpenOptions {
    pub document: ProjectDocument,
    #[serde(default, rename = "userProviders")]
    pub user_providers: ProviderSet,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRenderRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "surfaceId")]
    pub surface_id: String,
    /// Scene selected by the caller. Hosts that evaluate the bound document
    /// MUST render this scene rather than guessing from UI state; `None`
    /// resolves to the document's current scene.
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "sceneId")]
    pub scene_id: Option<String>,
    #[serde(rename = "timeMicroseconds")]
    pub time_us: i64,
    pub width: u32,
    pub height: u32,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "renderPayload"
    )]
    pub render_payload: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<f32>,
    #[serde(default)]
    pub sources: Vec<MediaSourceDescriptor>,
    #[serde(default, rename = "cancelled")]
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRenderResult {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "surfaceId")]
    pub surface_id: String,
    pub revision: ProjectRevision,
    pub frames: Vec<FrameResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub providers: Option<ProviderSet>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum SessionEvent {
    #[serde(rename = "state-changed")]
    StateChanged { next: SessionLifecycleState },
    #[serde(rename = "project-patched")]
    ProjectPatched {
        revision: ProjectRevision,
        patch: ProjectPatch,
    },
    #[serde(rename = "provider-changed")]
    ProviderChanged {
        capability: String,
        #[serde(rename = "providerId")]
        provider_id: String,
    },
    #[serde(rename = "error")]
    Error { error: EngineError },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportJobStatus {
    Queued,
    Running,
    Cancelled,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportJobRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "jobId")]
    pub job_id: String,
    #[serde(rename = "sceneId")]
    pub scene_id: String,
    pub destination: MediaSourceDescriptor,
    #[serde(rename = "startMicroseconds")]
    pub start_us: i64,
    #[serde(rename = "endMicroseconds")]
    pub end_us: i64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "documentRevision"
    )]
    pub document_revision: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "providerSetId"
    )]
    pub provider_set_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "encoderConfig"
    )]
    pub encoder_config: Option<serde_json::Value>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportResultStatus {
    Cancelled,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportProgressUpdate {
    #[serde(rename = "jobId")]
    pub job_id: String,
    pub status: ExportJobStatus,
    #[serde(rename = "completedMicroseconds")]
    pub completed_us: i64,
    #[serde(rename = "totalMicroseconds")]
    pub total_us: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<EngineError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportOutput {
    pub destination: MediaSourceDescriptor,
    #[serde(rename = "mimeType")]
    pub mime_type: String,
    #[serde(rename = "byteLength")]
    pub byte_length: u64,
    #[serde(rename = "providerId")]
    pub provider_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportResult {
    #[serde(rename = "jobId")]
    pub job_id: String,
    pub status: ExportResultStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<ExportOutput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<EngineError>,
}

pub type BoxedFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, EngineError>> + Send + 'a>>;

pub type SessionListener = Arc<dyn Fn(SessionEvent) + Send + Sync>;

pub trait HeadlessSession: Send + Sync {
    fn describe(&self) -> SessionDescriptor;
    fn snapshot<'a>(&'a self) -> BoxedFuture<'a, ProjectDocument>;
    fn attach_surface<'a>(&'a self, surface: RenderSurfaceDescriptor) -> BoxedFuture<'a, ()>;
    fn detach_surface<'a>(&'a self, surface_id: &'a str) -> BoxedFuture<'a, ()>;
    fn open_media<'a>(&'a self, source: MediaSourceDescriptor) -> BoxedFuture<'a, MediaHandle>;
    /// Merge metadata without replacing the source or restarting its decoder.
    fn update_media_metadata<'a>(
        &'a self,
        media_id: &'a str,
        metadata: serde_json::Map<String, serde_json::Value>,
    ) -> BoxedFuture<'a, ()>;
    fn close_media<'a>(&'a self, media_id: &'a str) -> BoxedFuture<'a, ()>;
    fn release_frame<'a>(&'a self, frame_id: &'a str) -> BoxedFuture<'a, ()>;
    fn select_provider<'a>(
        &'a self,
        request: SelectProviderRequest,
    ) -> BoxedFuture<'a, ProjectCommandResult>;
    fn apply<'a>(&'a self, command: ProjectCommand) -> BoxedFuture<'a, ProjectCommandResult>;
    /// Execute a `TimelineEditCommand` (protocol v1). Implementations
    /// without a timeline executor must return a structured
    /// `EditCommandUnsupported` failure — never throw, never partially
    /// mutate. (Task 0.4; executors land in Phase 1.)
    /// Authoritative mixed edit history. Scene entries replay their stored
    /// payload and touched settings; document transactions replay only native
    /// owned-path deltas. Both commit fresh monotonic revisions, preserving
    /// unrelated current provider/media state and retryable conflict stacks.
    /// Default: hosts without edit history fail structurally.
    fn undo_edit<'a>(&'a self) -> BoxedFuture<'a, TimelineEditResult> {
        Box::pin(async move {
            Ok(TimelineEditResult::Failed {
                command_id: "history".to_string(),
                error: EngineError::new(
                    EngineErrorCode::ProjectCommandRejected,
                    "edit history not wired for this session".to_string(),
                ),
            })
        })
    }
    fn redo_edit<'a>(&'a self) -> BoxedFuture<'a, TimelineEditResult> {
        Box::pin(async move {
            Ok(TimelineEditResult::Failed {
                command_id: "history".to_string(),
                error: EngineError::new(
                    EngineErrorCode::ProjectCommandRejected,
                    "edit history not wired for this session".to_string(),
                ),
            })
        })
    }
    fn begin_edit_group<'a>(&'a self, _label: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "edit history not wired for this session",
            ))
        })
    }
    fn end_edit_group<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "edit history not wired for this session",
            ))
        })
    }

    fn execute_edit<'a>(
        &'a self,
        command: TimelineEditCommand,
    ) -> BoxedFuture<'a, TimelineEditResult> {
        Box::pin(async move {
            Ok(TimelineEditResult::Failed {
                command_id: command.command_id().to_string(),
                error: EngineError::new(
                    EngineErrorCode::EditCommandUnsupported,
                    "timeline edit executor not wired for this session yet".to_string(),
                ),
            })
        })
    }
    fn render<'a>(&'a self, request: SessionRenderRequest) -> BoxedFuture<'a, SessionRenderResult>;
    fn export(&self, request: ExportJobRequest) -> Arc<dyn ExportJob>;
    fn subscribe(&self, listener: SessionListener) -> SubscriptionHandle;
    fn dispose<'a>(&'a self) -> BoxedFuture<'a, ()>;
}

pub trait ExportJob: Send + Sync {
    fn job_id(&self) -> &str;
    fn status(&self) -> ExportJobStatus;
    /// Subscribe to deterministic plan progress. Implementations that do not
    /// drive exports may retain the no-op default.
    fn progress(
        &self,
        _listener: Arc<dyn Fn(ExportProgressUpdate) + Send + Sync>,
    ) -> SubscriptionHandle {
        SubscriptionHandle::new(|| {})
    }
    fn cancel<'a>(&'a self) -> BoxedFuture<'a, ()>;
    fn result<'a>(&'a self) -> BoxedFuture<'a, ExportResult>;
}

pub struct SubscriptionHandle {
    unsubscribe: Box<dyn FnOnce() + Send + Sync>,
}

impl SubscriptionHandle {
    pub fn new(unsubscribe: impl FnOnce() + Send + Sync + 'static) -> Self {
        Self {
            unsubscribe: Box::new(unsubscribe),
        }
    }
    pub fn unsubscribe(self) {
        (self.unsubscribe)();
    }
}

pub trait HeadlessEngine: Send + Sync {
    fn api_version(&self) -> &'static str;
    fn open_session<'a>(
        &'a self,
        options: SessionOpenOptions,
    ) -> BoxedFuture<'a, Arc<dyn HeadlessSession>>;
    fn list_sessions(&self) -> Vec<SessionDescriptor>;
    fn list_capabilities(&self) -> Vec<CapabilityDescriptor>;
}
