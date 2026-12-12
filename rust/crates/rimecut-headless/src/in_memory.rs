//! Reference in-memory `HeadlessEngine` / `HeadlessSession`
//! implementation. Mirrors `packages/api/src/headless/in-memory.ts`
//! so Tauri, CLI and conformance suites share a known-correct
//! baseline.

use crate::canonical_json::canonical_json_string;
use crate::edit_history::{DocumentHistoryEntry, HistoryEntry};
use crate::engine_error::{EngineError, EngineErrorCode};
use crate::project_command::{
    ProjectCommand, ProjectCommandFailure, ProjectCommandKind, ProjectCommandResult, ProjectPatch,
    ProjectPatchOp,
};
use crate::project_document::{
    ProjectDocument, ProjectRevision, ProjectSceneRef, ProviderSelection, ProviderSet,
};
use crate::project_transaction::{
    execute_project_transaction, reapply_project_document_delta,
    validate_project_transaction_payload, DocumentDelta, DocumentDeltaDirection,
    ProjectTransactionExecution, ProjectTransactionHistory, ProjectTransactionPayload,
    ProjectTransactionRejection,
};
use crate::provider::{
    validate_lease_compatibility, ProviderCatalog, ProviderLease, ProviderSetLease,
    ProviderSetRequest,
};
use crate::provider_identity::{
    normalize_project_document, normalize_provider_id, normalize_provider_set,
};
use crate::session::{
    BoxedFuture, CapabilityDescriptor, ExportJob, ExportJobRequest, ExportJobStatus,
    ExportProgressUpdate, ExportResult, HeadlessEngine, HeadlessSession, MediaHandle,
    MediaSourceDescriptor, ProviderResolutionKind, ProviderResolutionReason,
    RenderSurfaceDescriptor, SelectProviderRequest, SessionDescriptor, SessionEvent,
    SessionLifecycleState, SessionListener, SessionOpenOptions, SessionProviderResolution,
    SessionRenderRequest, SessionRenderResult, SubscriptionHandle,
};
use crate::session_renderer::SessionRenderDriver;
use crate::timeline_command::{
    EditExecution, TimelineEditCommand, TimelineEditExecutor, TimelineEditResult,
};
use crate::HEADLESS_API_VERSION;
use parking_lot::Mutex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub type HashFactory = Arc<dyn Fn(&str) -> String + Send + Sync>;
pub type IdFactory = Arc<dyn Fn() -> String + Send + Sync>;

/// Engine construction options. Defaults use SHA-256 for
/// `ProjectRevision.hash` and a monotonic `inmem-N` counter for
/// session ids so tests can substitute deterministic factories
/// without opening the constructor to unrelated knobs.
#[derive(Clone, Default)]
pub struct InMemoryEngineOptions {
    pub id_factory: Option<IdFactory>,
    pub hash_factory: Option<HashFactory>,
    pub capabilities: Vec<CapabilityDescriptor>,
    /// Execution host platform, independent of persisted project provenance.
    /// Hosts with a provider catalog should supply their actual runtime target.
    pub platform: Option<String>,
    pub provider_catalog: Option<Arc<ProviderCatalog>>,
    /// Capability id → public provider id used as the baseline when a
    /// document/user selection set is empty, and as the whole-set
    /// fallback when the preferred or acquire/activation path fails.
    pub public_fallback: HashMap<String, String>,
    /// Task 1.1: host-injected timeline edit executor (SDK-backed).
    /// None keeps `execute_edit` on the `edit-command-unsupported`
    /// default.
    pub edit_executor: Option<Arc<dyn TimelineEditExecutor>>,
    pub render_driver: Option<Arc<dyn SessionRenderDriver>>,
    pub export_driver_factory: Option<crate::ExportJobDriverFactory>,
}

impl std::fmt::Debug for InMemoryEngineOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InMemoryEngineOptions")
            .field("id_factory", &self.id_factory.as_ref().map(|_| "<Fn>"))
            .field("hash_factory", &self.hash_factory.as_ref().map(|_| "<Fn>"))
            .finish()
    }
}

pub struct InMemoryHeadlessEngine {
    inner: Arc<EngineInner>,
}

struct EngineInner {
    sessions: Mutex<Vec<Arc<InMemoryHeadlessSession>>>,
    id_factory: IdFactory,
    hash_factory: HashFactory,
    capabilities: Vec<CapabilityDescriptor>,
    platform: Option<String>,
    provider_catalog: Option<Arc<ProviderCatalog>>,
    public_fallback: HashMap<String, String>,
    edit_executor: Option<Arc<dyn TimelineEditExecutor>>,
    render_driver: Option<Arc<dyn SessionRenderDriver>>,
    export_driver_factory: Option<crate::ExportJobDriverFactory>,
}

/// Provider acquisition inputs retained by the session so an activation
/// failure can retry the complete configured public fallback.
#[derive(Clone)]
struct ProviderSessionPlan {
    session_id: String,
    platform: String,
    capabilities: Vec<String>,
    fallback_preferred: HashMap<String, String>,
    has_complete_fallback: bool,
}

impl ProviderSessionPlan {
    fn new(
        session_id: String,
        platform: String,
        capabilities: Vec<String>,
        public_fallback: &HashMap<String, String>,
    ) -> Self {
        let fallback_preferred: HashMap<String, String> = capabilities
            .iter()
            .filter_map(|capability| {
                public_fallback
                    .get(capability)
                    .map(|provider_id| (capability.clone(), provider_id.clone()))
            })
            .collect();
        let has_complete_fallback =
            !capabilities.is_empty() && fallback_preferred.len() == capabilities.len();
        Self {
            session_id,
            platform,
            capabilities,
            fallback_preferred,
            has_complete_fallback,
        }
    }

    fn request(&self, preferred: &HashMap<String, String>) -> ProviderSetRequest {
        ProviderSetRequest {
            session_id: self.session_id.clone(),
            platform: self.platform.clone(),
            capabilities: self.capabilities.clone(),
            preferred: preferred.clone(),
        }
    }

    fn fallback_request(&self) -> Option<ProviderSetRequest> {
        self.has_complete_fallback
            .then(|| self.request(&self.fallback_preferred))
    }
}

async fn activate_lease_set(
    leases: &HashMap<String, Arc<dyn ProviderLease>>,
) -> Result<(), EngineError> {
    let mut activated: Vec<&Arc<dyn ProviderLease>> = Vec::new();
    for lease in leases.values() {
        if let Err(error) = lease.activate().await {
            for completed in activated.into_iter().rev() {
                let _ = completed.deactivate().await;
            }
            return Err(error);
        }
        activated.push(lease);
    }
    Ok(())
}

async fn dispose_lease_set(leases: &HashMap<String, Arc<dyn ProviderLease>>) {
    for lease in leases.values() {
        let _ = lease.dispose().await;
    }
}

fn provider_init_failed(error: EngineError) -> EngineError {
    EngineError::new(
        EngineErrorCode::ProviderInitFailed,
        format!("provider activation failed: {error}"),
    )
    .with_detail("cause", error.message)
}

/// Preserve transition failures which happen while cleaning up a candidate or
/// restoring the old lease.  These are part of the provider contract rather
/// than best-effort logging: callers must be able to distinguish a failed
/// switch from a clean rejection.
fn provider_transition_failure(
    primary: EngineError,
    cleanup: Option<EngineError>,
    recovery: Option<EngineError>,
) -> EngineError {
    let mut error = primary;
    if let Some(cleanup) = cleanup {
        error = error.with_detail("cleanupError", cleanup.message);
    }
    if let Some(recovery) = recovery {
        error = error
            .with_detail("recoveryError", recovery.message)
            .with_detail("recoveryFailed", true);
    }
    error
}

fn provider_identity_failure(
    error: crate::provider_identity::ProviderIdentityError,
) -> EngineError {
    EngineError::new(
        EngineErrorCode::SessionInvalid,
        format!("provider identity migrations unavailable: {error}"),
    )
    .with_detail("reason", "provider-identity-unavailable")
}

#[derive(Clone, Copy)]
struct ProviderResolutionStatus {
    kind: ProviderResolutionKind,
    reason: Option<ProviderResolutionReason>,
}

impl ProviderResolutionStatus {
    fn resolved() -> Self {
        Self {
            kind: ProviderResolutionKind::Resolved,
            reason: None,
        }
    }

    fn fallback(reason: ProviderResolutionReason) -> Self {
        Self {
            kind: ProviderResolutionKind::Fallback,
            reason: Some(reason),
        }
    }
}

fn primary_resolution_reason(error: &EngineError) -> ProviderResolutionReason {
    if error.detail.get("reason").and_then(Value::as_str) == Some("incompatible") {
        return ProviderResolutionReason::Incompatible;
    }
    match error.code {
        EngineErrorCode::ProviderUnavailable | EngineErrorCode::ProviderNotFound => {
            ProviderResolutionReason::Unavailable
        }
        _ => ProviderResolutionReason::AcquireFailed,
    }
}

impl InMemoryHeadlessEngine {
    pub fn new(options: InMemoryEngineOptions) -> Self {
        let counter = Arc::new(AtomicU64::new(0));
        let default_counter = counter.clone();
        let id_factory: IdFactory = options.id_factory.unwrap_or_else(|| {
            Arc::new(move || {
                let n = default_counter.fetch_add(1, Ordering::SeqCst) + 1;
                format!("inmem-{n}")
            })
        });
        let hash_factory: HashFactory =
            options.hash_factory.unwrap_or_else(|| Arc::new(sha256_hex));
        Self {
            inner: Arc::new(EngineInner {
                sessions: Mutex::new(Vec::new()),
                id_factory,
                hash_factory,
                capabilities: options.capabilities,
                platform: options.platform,
                provider_catalog: options.provider_catalog,
                public_fallback: options.public_fallback,
                edit_executor: options.edit_executor,
                render_driver: options.render_driver,
                export_driver_factory: options.export_driver_factory,
            }),
        }
    }
}

impl InMemoryHeadlessEngine {
    /// Host-only reservation seam: prepare the generated identity before acquiring providers.
    #[doc(hidden)]
    pub fn open_session_with_prepare<'a>(
        &'a self,
        mut options: SessionOpenOptions,
        prepare: impl FnOnce(&str) -> Result<(), EngineError> + Send + 'a,
    ) -> BoxedFuture<'a, Arc<dyn HeadlessSession>> {
        let inner = self.inner.clone();
        Box::pin(async move {
            // Document boundary: canonicalize authored provider identities
            // (document and injected user preferences) before any provider
            // resolution. Revision, metadata timestamps, config and unknown
            // envelopes are preserved.
            normalize_project_document(&mut options.document).map_err(provider_identity_failure)?;
            normalize_provider_set(&mut options.user_providers)
                .map_err(provider_identity_failure)?;
            if options.document.revision.counter > crate::project_document::MAX_REVISION_COUNTER {
                return Err(EngineError::new(
                    EngineErrorCode::SessionInvalid,
                    "revision counter exceeds portable safe integer maximum",
                ));
            }
            let session_id = (inner.id_factory)();
            prepare(&session_id)?;
            let platform = inner
                .platform
                .clone()
                .unwrap_or_else(|| options.document.metadata.host.platform.clone());
            let mut requested_providers = options.document.providers.clone();
            for (capability, selection) in &options.user_providers {
                requested_providers
                    .entry(capability.clone())
                    .or_insert_with(|| selection.clone());
            }
            let has_explicit_selection = !requested_providers.is_empty();
            let capabilities: Vec<String> = if has_explicit_selection {
                requested_providers.keys().cloned().collect()
            } else {
                let mut baseline: Vec<String> = inner.public_fallback.keys().cloned().collect();
                baseline.sort();
                baseline
            };
            let preferred: HashMap<String, String> = if has_explicit_selection {
                requested_providers
                    .iter()
                    .map(|(capability, selection)| {
                        (capability.clone(), selection.provider_id.clone())
                    })
                    .collect()
            } else {
                // Baseline capabilities come from the configured public
                // fallback map; name them explicitly so the catalog never
                // picks a provider by arbitrary iteration order.
                capabilities
                    .iter()
                    .filter_map(|capability| {
                        inner
                            .public_fallback
                            .get(capability)
                            .map(|provider_id| (capability.clone(), provider_id.clone()))
                    })
                    .collect()
            };
            let plan = ProviderSessionPlan::new(
                session_id.clone(),
                platform.clone(),
                capabilities,
                &inner.public_fallback,
            );
            let mut resolution: Option<ProviderResolutionStatus> = None;
            let provider_lease = if let Some(catalog) = &inner.provider_catalog {
                if plan.capabilities.is_empty() {
                    None
                } else {
                    let primary = catalog.as_ref().acquire(plan.request(&preferred)).await;
                    match primary {
                        Ok(lease) => {
                            resolution = Some(ProviderResolutionStatus::resolved());
                            Some(lease)
                        }
                        Err(primary_error) => {
                            let Some(fallback) = plan.fallback_request() else {
                                return Err(primary_error);
                            };
                            match catalog.as_ref().acquire(fallback).await {
                                Ok(lease) => {
                                    resolution = Some(ProviderResolutionStatus::fallback(
                                        primary_resolution_reason(&primary_error),
                                    ));
                                    Some(lease)
                                }
                                Err(_) => return Err(primary_error),
                            }
                        }
                    }
                }
            } else {
                None
            };
            let provider_plan = provider_lease
                .as_ref()
                .filter(|_| {
                    !matches!(
                        resolution,
                        Some(status) if status.kind == ProviderResolutionKind::Fallback
                    )
                })
                .map(|_| plan);
            let session = Arc::new(InMemoryHeadlessSession::new(
                session_id,
                platform,
                options.document,
                options.user_providers,
                inner.hash_factory.clone(),
                provider_lease,
                provider_plan,
                resolution,
                inner.provider_catalog.clone(),
                inner.edit_executor.clone(),
                inner.render_driver.clone(),
                inner.export_driver_factory.clone(),
            ));
            session.initialize().await?;
            inner.sessions.lock().push(session.clone());
            Ok(session as Arc<dyn HeadlessSession>)
        })
    }
}

impl Default for InMemoryHeadlessEngine {
    fn default() -> Self {
        Self::new(InMemoryEngineOptions::default())
    }
}

impl HeadlessEngine for InMemoryHeadlessEngine {
    fn api_version(&self) -> &'static str {
        HEADLESS_API_VERSION
    }

    fn open_session<'a>(
        &'a self,
        options: SessionOpenOptions,
    ) -> BoxedFuture<'a, Arc<dyn HeadlessSession>> {
        self.open_session_with_prepare(options, |_| Ok(()))
    }

    fn list_sessions(&self) -> Vec<SessionDescriptor> {
        self.inner
            .sessions
            .lock()
            .iter()
            .map(|session| session.describe())
            .collect()
    }

    fn list_capabilities(&self) -> Vec<CapabilityDescriptor> {
        self.inner.capabilities.clone()
    }
}
fn increment_revision_counter(counter: u64) -> Result<u64, EngineError> {
    if counter >= crate::project_document::MAX_REVISION_COUNTER {
        return Err(EngineError::new(
            EngineErrorCode::ProjectCommandRejected,
            "project revision counter exhausted",
        )
        .with_detail("reason", "revision-exhausted"));
    }
    Ok(counter + 1)
}

fn history_failure(message: &str) -> TimelineEditResult {
    TimelineEditResult::Failed {
        command_id: "history".to_string(),
        error: EngineError::new(EngineErrorCode::ProjectCommandRejected, message.to_string()),
    }
}

fn validate_related_scene_updates(
    document: &ProjectDocument,
    edited_scene_id: &str,
    updates: &[rimecut_timeline::ScenePayloadUpdate],
) -> Result<Vec<(usize, String, Value)>, EngineError> {
    let mut seen = std::collections::HashSet::with_capacity(updates.len());
    let mut validated = Vec::with_capacity(updates.len());
    for update in updates {
        if update.scene_id == edited_scene_id {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "related scene update targets the primary scene",
            ));
        }
        if !seen.insert(update.scene_id.as_str()) {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                format!("duplicate related scene update for {}", update.scene_id),
            ));
        }
        if !update.scene_payload.is_object() {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                format!(
                    "related scene {} payload must be an object",
                    update.scene_id
                ),
            ));
        }
        if update
            .scene_payload
            .get("id")
            .is_some_and(|id| id.as_str() != Some(update.scene_id.as_str()))
        {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                format!(
                    "related scene {} payload id does not match",
                    update.scene_id
                ),
            ));
        }
        let Some(scene_index) = document
            .scenes
            .iter()
            .position(|scene| scene.scene_id == update.scene_id)
        else {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                format!("related scene {} does not exist", update.scene_id),
            ));
        };
        validated.push((
            scene_index,
            update.scene_id.clone(),
            update.scene_payload.clone(),
        ));
    }
    Ok(validated)
}

fn replace_stored_scene_payload(stored: &mut Value, replacement: Value) {
    if let Some(inner) = stored.get_mut("scenePayload") {
        *inner = replacement;
    } else {
        *stored = replacement;
    }
}

struct SessionState {
    lifecycle: SessionLifecycleState,
    provider_transitioning: bool,
    /// Authored provider intent (normalized canonical identities). Snapshots
    /// persist exactly this set; runtime fallback never rewrites it.
    document: ProjectDocument,
    /// Provider identities that are actually leased and active. Descriptors,
    /// rendering and export read this set, so a diagnosed fallback is visible
    /// without overwriting the authored pins or their configuration.
    providers: ProviderSet,
    /// Startup catalog set decision. `None` when no provider set was acquired.
    /// `describe` combines this with the startup fallback leases below.
    provider_resolution: Option<ProviderResolutionStatus>,
    /// Capability → provider id as activated by a startup fallback set. Only
    /// set when the startup decision was `fallback`; a capability leaves the
    /// unresolved set only when its live identity changes or an explicit
    /// `project.set-provider` succeeds for it.
    startup_fallback_leases: Option<BTreeMap<String, String>>,
    /// Capabilities explicitly selected by a committed `project.set-provider`
    /// command; `project.clear-provider` does not supersede a fallback.
    explicit_provider_selections: BTreeSet<String>,
    media: std::collections::HashMap<String, MediaSourceDescriptor>,
    frames: std::collections::HashSet<String>,
    surfaces: std::collections::HashMap<String, RenderSurfaceDescriptor>,
    listeners: Vec<(u64, SessionListener)>,
    listener_counter: u64,
    /// Task 0.3 idempotency: applied results by `commandId`
    /// `(command_id, payload_key, result)`; insertion order = LRU
    /// order, bounded by APPLIED_COMMAND_LIMIT. Replaying an applied
    /// id returns the cached result without dispatching or bumping
    /// revision; the same id with a different canonical payload
    /// rejects.
    applied_commands: std::collections::VecDeque<(String, String, ProjectCommandResult)>,
    /// Task 1.1: applied EDIT results by commandId (same replay /
    /// conflict / bound semantics as `applied_commands`).
    applied_edit_commands: std::collections::VecDeque<(String, String, TimelineEditResult)>,
    /// Task 2.1: authoritative edit undo/redo history.
    edit_history: crate::edit_history::EditHistory,
}

/// Keeps export admission closed for the complete asynchronous provider swap.
/// Drop also restores admission when the applying future is cancelled.
struct ProviderTransitionGuard(Arc<Mutex<SessionState>>);
impl Drop for ProviderTransitionGuard {
    fn drop(&mut self) {
        self.0.lock().provider_transitioning = false;
    }
}

/// Bound for the applied-command replay cache (matches the TS twin).
const APPLIED_COMMAND_LIMIT: usize = 1024;

pub struct InMemoryHeadlessSession {
    session_id: String,
    platform: String,
    hash_factory: HashFactory,
    provider_catalog: Option<Arc<ProviderCatalog>>,
    provider_plan: Option<ProviderSessionPlan>,
    provider_leases: tokio::sync::Mutex<std::collections::HashMap<String, Arc<dyn ProviderLease>>>,
    export_jobs: Arc<Mutex<HashMap<String, RegisteredExport>>>,
    state: Arc<Mutex<SessionState>>,
    /// Serialises `apply()` calls so no two commands mutate the document concurrently.
    apply_lock: tokio::sync::Mutex<()>,
    edit_executor: Option<Arc<dyn TimelineEditExecutor>>,
    render_driver: Option<Arc<dyn SessionRenderDriver>>,
    export_driver_factory: Option<crate::ExportJobDriverFactory>,
}

/// Live export identity. A `Reserved` entry guards a job id while its host
/// driver is being constructed, so a parallel or reentrant export with the
/// same id fails before it can acquire another host. No registry lock is held
/// across the factory call.
enum RegisteredExport {
    Reserved,
    Live(Arc<dyn ExportJob>),
}

/// Releases an in-flight reservation unless the job was registered or the
/// reservation was already drained by dispose. Any early validation/factory
/// failure therefore allows the same id to be retried.
struct ExportReservation {
    registry: Arc<Mutex<HashMap<String, RegisteredExport>>>,
    job_id: String,
    committed: bool,
}

impl ExportReservation {
    fn commit(&mut self, job: Arc<dyn ExportJob>) -> bool {
        let registered = {
            let mut registry = self.registry.lock();
            match registry.get_mut(&self.job_id) {
                Some(entry @ RegisteredExport::Reserved) => {
                    *entry = RegisteredExport::Live(job);
                    true
                }
                _ => false,
            }
        };
        self.committed = registered;
        registered
    }
}

impl Drop for ExportReservation {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let mut registry = self.registry.lock();
        if matches!(registry.get(&self.job_id), Some(RegisteredExport::Reserved)) {
            registry.remove(&self.job_id);
        }
    }
}

/// Session-owned view of a job. It removes itself from the live registry
/// once the consumer observes a terminal result, without widening the API.
struct TrackedExportJob {
    job: Arc<dyn ExportJob>,
    registry: Arc<Mutex<HashMap<String, RegisteredExport>>>,
}

impl ExportJob for TrackedExportJob {
    fn job_id(&self) -> &str {
        self.job.job_id()
    }

    fn status(&self) -> ExportJobStatus {
        self.job.status()
    }

    fn progress(
        &self,
        listener: Arc<dyn Fn(ExportProgressUpdate) + Send + Sync>,
    ) -> SubscriptionHandle {
        self.job.progress(listener)
    }

    fn cancel<'a>(&'a self) -> BoxedFuture<'a, ()> {
        self.job.cancel()
    }

    fn result<'a>(&'a self) -> BoxedFuture<'a, ExportResult> {
        Box::pin(async move {
            let outcome = self.job.result().await;
            let mut registry = self.registry.lock();
            // Never remove a newer job that reused the id after this one settled.
            if matches!(registry.get(self.job.job_id()), Some(RegisteredExport::Live(job)) if Arc::ptr_eq(job, &self.job))
            {
                registry.remove(self.job.job_id());
            }
            outcome
        })
    }
}

impl InMemoryHeadlessSession {
    fn new(
        session_id: String,
        platform: String,
        document: ProjectDocument,
        user_providers: ProviderSet,
        hash_factory: HashFactory,
        provider_lease: Option<ProviderSetLease>,
        provider_plan: Option<ProviderSessionPlan>,
        provider_resolution: Option<ProviderResolutionStatus>,
        provider_catalog: Option<Arc<ProviderCatalog>>,
        edit_executor: Option<Arc<dyn TimelineEditExecutor>>,
        render_driver: Option<Arc<dyn SessionRenderDriver>>,
        export_driver_factory: Option<crate::ExportJobDriverFactory>,
    ) -> Self {
        let document = merge_user_providers(document, user_providers);
        let providers = document.providers.clone();
        let state = SessionState {
            lifecycle: SessionLifecycleState::Created,
            provider_transitioning: false,
            document,
            providers,
            provider_resolution,
            startup_fallback_leases: None,
            explicit_provider_selections: BTreeSet::new(),
            media: std::collections::HashMap::new(),
            frames: std::collections::HashSet::new(),
            surfaces: std::collections::HashMap::new(),
            listeners: Vec::new(),
            listener_counter: 0,
            applied_commands: std::collections::VecDeque::new(),
            applied_edit_commands: std::collections::VecDeque::new(),
            edit_history: crate::edit_history::EditHistory::default(),
        };
        let provider_leases = provider_lease
            .map(|lease| lease.leases().clone())
            .unwrap_or_default();
        Self {
            session_id,
            platform,
            hash_factory,
            provider_catalog,
            provider_plan,
            provider_leases: tokio::sync::Mutex::new(provider_leases),
            export_jobs: Arc::new(Mutex::new(HashMap::new())),
            state: Arc::new(Mutex::new(state)),
            apply_lock: tokio::sync::Mutex::new(()),
            edit_executor,
            render_driver,
            export_driver_factory,
        }
    }

    async fn initialize(&self) -> Result<(), EngineError> {
        self.assert_not_disposed()?;
        if self.state.lock().lifecycle != SessionLifecycleState::Created {
            return Err(EngineError::new(
                EngineErrorCode::SessionInvalid,
                "session already initialized",
            )
            .with_detail("sessionId", self.session_id.clone()));
        }
        self.transition(SessionLifecycleState::Initializing);
        {
            let mut leases = self.provider_leases.lock().await;
            if !leases.is_empty() {
                if let Err(primary_error) = activate_lease_set(&*leases).await {
                    dispose_lease_set(&*leases).await;
                    leases.clear();
                    match self.acquire_fallback_set().await {
                        Ok(Some(fallback)) => {
                            if let Err(fallback_error) = activate_lease_set(fallback.leases()).await
                            {
                                dispose_lease_set(fallback.leases()).await;
                                self.transition(SessionLifecycleState::Disposed);
                                return Err(provider_init_failed(fallback_error));
                            }
                            *leases = fallback.leases().clone();
                            self.state.lock().provider_resolution =
                                Some(ProviderResolutionStatus::fallback(
                                    ProviderResolutionReason::ActivationFailed,
                                ));
                        }
                        _ => {
                            self.transition(SessionLifecycleState::Disposed);
                            return Err(provider_init_failed(primary_error));
                        }
                    }
                }
                self.publish_active_providers(&*leases);
            }
        }
        self.transition(SessionLifecycleState::Ready);
        Ok(())
    }

    async fn acquire_fallback_set(&self) -> Result<Option<ProviderSetLease>, EngineError> {
        let (Some(catalog), Some(plan)) = (&self.provider_catalog, &self.provider_plan) else {
            return Ok(None);
        };
        let Some(request) = plan.fallback_request() else {
            return Ok(None);
        };
        catalog.as_ref().acquire(request).await.map(Some)
    }

    /// Publish the descriptor identities of the leases that actually
    /// activated as the session's active provider set. Authored pins in
    /// `document.providers` are never overwritten: a diagnosed whole-set
    /// fallback only changes the active identity while the snapshot keeps the
    /// explicit pin, its config and its extra fields. Configuration and
    /// extensions are exposed on the descriptor only while the active
    /// identity still matches the authored selection; a fallback lease is
    /// described by its own identity alone.
    fn publish_active_providers(&self, leases: &HashMap<String, Arc<dyn ProviderLease>>) {
        let mut state = self.state.lock();
        if state.startup_fallback_leases.is_none()
            && state
                .provider_resolution
                .is_some_and(|resolution| resolution.kind == ProviderResolutionKind::Fallback)
        {
            // Snapshot the identities of the fallback set that actually
            // activated. They anchor the diagnosis independently of authored
            // pins: an empty authored document still reports the fallback until
            // each capability is explicitly reselected or its lease changes.
            state.startup_fallback_leases = Some(
                leases
                    .iter()
                    .map(|(capability, lease)| {
                        (capability.clone(), lease.descriptor().provider_id.clone())
                    })
                    .collect(),
            );
        }
        for (capability, lease) in leases {
            let descriptor = lease.descriptor();
            let replacement = match state.providers.get(capability) {
                Some(existing)
                    if existing.provider_id == descriptor.provider_id
                        && existing.capability_version == descriptor.capability_version =>
                {
                    continue;
                }
                Some(existing) if existing.provider_id == descriptor.provider_id => {
                    // Same identity, different descriptor version: keep the
                    // authored selection and take the live version.
                    let mut next = existing.clone();
                    next.capability_version = descriptor.capability_version.clone();
                    next
                }
                Some(_) | None => ProviderSelection {
                    extra: Default::default(),
                    provider_id: descriptor.provider_id.clone(),
                    capability_version: descriptor.capability_version.clone(),
                    config: None,
                },
            };
            state.providers.insert(capability.clone(), replacement);
        }
    }

    fn assert_not_disposed(&self) -> Result<(), EngineError> {
        let state = self.state.lock();
        if matches!(
            state.lifecycle,
            SessionLifecycleState::Disposing | SessionLifecycleState::Disposed
        ) {
            return Err(EngineError::new(
                EngineErrorCode::SessionDisposed,
                "session already disposed",
            )
            .with_detail("sessionId", self.session_id.clone()));
        }
        Ok(())
    }
    fn transition(&self, next: SessionLifecycleState) {
        let listeners = {
            let mut state = self.state.lock();
            if state.lifecycle == next {
                return;
            }
            state.lifecycle = next;
            state
                .listeners
                .iter()
                .map(|(_, listener)| listener.clone())
                .collect::<Vec<_>>()
        };
        let event = SessionEvent::StateChanged { next };
        for listener in listeners {
            listener(event.clone());
        }
    }

    fn emit(&self, event: SessionEvent) {
        let listeners = {
            let state = self.state.lock();
            state
                .listeners
                .iter()
                .map(|(_, l)| l.clone())
                .collect::<Vec<_>>()
        };
        for listener in listeners {
            listener(event.clone());
        }
    }

    fn emit_provider_delta(&self, previous: &ProviderSet, next: &ProviderSet) {
        let mut capabilities: Vec<&String> = previous.keys().collect();
        for capability in next.keys() {
            if !capabilities.contains(&capability) {
                capabilities.push(capability);
            }
        }
        for capability in capabilities {
            let before = previous.get(capability).map(|s| &s.provider_id);
            let after = next.get(capability).map(|s| &s.provider_id);
            if before == after {
                continue;
            }
            if let Some(after) = after {
                self.emit(SessionEvent::ProviderChanged {
                    capability: capability.clone(),
                    provider_id: after.clone(),
                });
            }
        }
    }

    fn next_revision(&self, command: &ProjectCommand) -> Result<ProjectRevision, EngineError> {
        let counter = increment_revision_counter(self.state.lock().document.revision.counter)?;
        let hash_value = json!({
            "commandId": command.command_id,
            "kind": command.kind,
            "counter": counter,
            "payload": command.payload,
        });
        let hash_input = canonical_json_string(&hash_value);
        let hash = (self.hash_factory)(&hash_input);
        Ok(ProjectRevision { counter, hash })
    }

    fn cache_project_result(
        &self,
        command: &ProjectCommand,
        payload_key: String,
        result: ProjectCommandResult,
    ) -> ProjectCommandResult {
        let mut state = self.state.lock();
        state
            .applied_commands
            .push_back((command.command_id.clone(), payload_key, result.clone()));
        while state.applied_commands.len() > APPLIED_COMMAND_LIMIT {
            state.applied_commands.pop_front();
        }
        result
    }

    fn apply_project_transaction(
        &self,
        command: &ProjectCommand,
        document: ProjectDocument,
        payload_key: String,
    ) -> ProjectCommandResult {
        let fail = |error| {
            ProjectCommandResult::Failed(ProjectCommandFailure {
                command_id: command.command_id.clone(),
                error,
            })
        };
        if let Err(rejection) = validate_project_transaction_payload(&command.payload) {
            return fail(transaction_error(rejection));
        }
        let payload: ProjectTransactionPayload =
            match serde_json::from_value(command.payload.clone()) {
                Ok(payload) => payload,
                Err(error) => {
                    return fail(EngineError::new(
                        EngineErrorCode::ProjectCommandRejected,
                        error.to_string(),
                    ));
                }
            };
        let recorded = payload.history == ProjectTransactionHistory::Record;
        if recorded {
            if let Err(error) = self.state.lock().edit_history.validate_document() {
                return fail(error);
            }
        }
        let execution = match execute_project_transaction(document.clone(), &payload) {
            Ok(execution) => execution,
            Err(rejection) => return fail(transaction_error(rejection)),
        };
        let (mut document, delta) = match execution {
            ProjectTransactionExecution::Unchanged => {
                let history = Some(self.state.lock().edit_history.history_state());
                return self.cache_project_result(
                    command,
                    payload_key,
                    ProjectCommandResult::Unchanged {
                        command_id: command.command_id.clone(),
                        revision: document.revision.clone(),
                        document,
                        history,
                    },
                );
            }
            ProjectTransactionExecution::Changed { document, delta } => (document, delta),
        };
        let business = delta.changes.iter().any(|change| {
            !matches!(
                change.path.as_str(),
                "/currentSceneId" | "/metadata/updatedAtMs"
            )
        });
        if !recorded && business {
            if let Err(error) = self.state.lock().edit_history.validate_document() {
                return fail(error);
            }
        }
        let revision = match self.next_revision(command) {
            Ok(revision) => revision,
            Err(error) => return fail(error),
        };
        document.revision = revision.clone();
        let patch = document_delta_patch(&delta);
        let (history, undo_token) = {
            let mut state = self.state.lock();
            if recorded {
                if let Err(error) = state.edit_history.push_document(DocumentHistoryEntry {
                    undo_token: format!("undo-{}", command.command_id),
                    command_ids: vec![command.command_id.clone()],
                    delta,
                }) {
                    return fail(error);
                }
            } else if business {
                state.edit_history.clear_redo();
                state.edit_history.terminate_merge();
            }
            state.document = document.clone();
            let history = state.edit_history.history_state();
            let token = if recorded {
                history.undo_token.clone()
            } else {
                None
            };
            (Some(history), token)
        };
        let result = ProjectCommandResult::Applied {
            command_id: command.command_id.clone(),
            next_revision: revision.clone(),
            document,
            patch: patch.clone(),
            undo_token,
            history,
        };
        let result = self.cache_project_result(command, payload_key, result);
        self.emit(SessionEvent::ProjectPatched { revision, patch });
        result
    }

    fn reapply_document_delta(
        &self,
        entry: DocumentHistoryEntry,
        direction: DocumentDeltaDirection,
    ) -> TimelineEditResult {
        let current = self.state.lock().document.clone();
        let command_id = format!(
            "{}:{}",
            if matches!(direction, DocumentDeltaDirection::Undo) {
                "undo"
            } else {
                "redo"
            },
            entry.undo_token
        );
        let execution =
            match reapply_project_document_delta(current.clone(), &entry.delta, direction) {
                Ok(execution) => execution,
                Err(rejection) => {
                    return TimelineEditResult::Failed {
                        command_id,
                        error: transaction_error(rejection),
                    };
                }
            };
        let (mut document, delta) = match execution {
            ProjectTransactionExecution::Changed { document, delta } => (document, Some(delta)),
            ProjectTransactionExecution::Unchanged => {
                return TimelineEditResult::Unchanged {
                    command_id,
                    revision: current.revision.clone(),
                    document: current,
                    history: None,
                };
            }
        };
        let Some(delta) = delta else {
            return TimelineEditResult::Failed {
                command_id,
                error: EngineError::new(
                    EngineErrorCode::ProjectCommandRejected,
                    "changed document history execution did not produce a delta",
                ),
            };
        };
        let counter = match increment_revision_counter(current.revision.counter) {
            Ok(counter) => counter,
            Err(error) => return TimelineEditResult::Failed { command_id, error },
        };
        let hash = (self.hash_factory)(&canonical_json_string(
            &json!({"commandId":command_id,"kind":"history.reapply-document","counter":counter,"payload":delta}),
        ));
        let revision = ProjectRevision { counter, hash };
        document.revision = revision.clone();
        let patch = document_delta_patch(&delta);
        self.state.lock().document = document.clone();
        self.emit(SessionEvent::ProjectPatched {
            revision: revision.clone(),
            patch: patch.clone(),
        });
        TimelineEditResult::Applied {
            command_id,
            next_revision: revision,
            patch,
            undo_token: entry.undo_token,
            document,
            history: None,
        }
    }

    /// Re-apply a stored scene payload through the normal commit path
    /// (revision bump + event) — the undo/redo mechanism.
    fn reapply_scene_payload<'a>(
        &'a self,
        scene_id: &'a str,
        payload: serde_json::Value,
        related_payloads: std::collections::BTreeMap<String, serde_json::Value>,
        settings: Option<serde_json::Value>,
        expected_payload: serde_json::Value,
        expected_related_payloads: std::collections::BTreeMap<String, serde_json::Value>,
        expected_settings: Option<serde_json::Value>,
        command_id: &'a str,
        undo_token: String,
    ) -> BoxedFuture<'a, TimelineEditResult> {
        Box::pin(async move {
            let current = {
                let state = self.state.lock();
                state.document.clone()
            };
            let Some(scene_index) = current
                .scenes
                .iter()
                .position(|scene| scene.scene_id == scene_id)
            else {
                return Ok(history_failure(&format!(
                    "scene {scene_id} vanished since the edit"
                )));
            };
            if canonical_json_string(&current.scenes[scene_index].payload)
                != canonical_json_string(&expected_payload)
            {
                return Ok(history_failure(
                    "scene changed outside timeline edit history",
                ));
            }
            if related_payloads.len() != expected_related_payloads.len()
                || related_payloads.keys().any(|related_scene_id| {
                    !expected_related_payloads.contains_key(related_scene_id)
                })
            {
                return Ok(history_failure(
                    "related scene history snapshots are inconsistent",
                ));
            }
            let mut related_targets = Vec::with_capacity(expected_related_payloads.len());
            for (related_scene_id, expected_related_payload) in &expected_related_payloads {
                if related_scene_id == scene_id {
                    return Ok(history_failure(
                        "history related scene matches the edited scene",
                    ));
                }
                let Some(related_scene_index) = current
                    .scenes
                    .iter()
                    .position(|scene| scene.scene_id.as_str() == related_scene_id.as_str())
                else {
                    return Ok(history_failure(&format!(
                        "related scene {related_scene_id} vanished since the edit"
                    )));
                };
                if canonical_json_string(&current.scenes[related_scene_index].payload)
                    != canonical_json_string(expected_related_payload)
                {
                    return Ok(history_failure(
                        "related scene changed outside timeline edit history",
                    ));
                }
                let Some(related_payload) = related_payloads.get(related_scene_id) else {
                    return Ok(history_failure(
                        "related scene history snapshots are inconsistent",
                    ));
                };
                related_targets.push((related_scene_index, related_payload.clone()));
            }

            let counter = match increment_revision_counter(current.revision.counter) {
                Ok(counter) => counter,
                Err(error) => {
                    return Ok(TimelineEditResult::Failed {
                        command_id: command_id.to_string(),
                        error,
                    });
                }
            };
            let hash_value = json!({
                "commandId": command_id,
                "kind": "history.reapply",
                "counter": counter,
                "payload": payload,
            });
            let hash = (self.hash_factory)(&canonical_json_string(&hash_value));
            let mut next_document = current.clone();
            next_document.scenes[scene_index].payload = payload;
            let mut ops = vec![ProjectPatchOp::Replace {
                path: format!("/scenes/{scene_index}/payload"),
                value: next_document.scenes[scene_index].payload.clone(),
            }];
            for (related_scene_index, related_payload) in related_targets {
                next_document.scenes[related_scene_index].payload = related_payload;
                ops.push(ProjectPatchOp::Replace {
                    path: format!("/scenes/{related_scene_index}/payload"),
                    value: next_document.scenes[related_scene_index].payload.clone(),
                });
            }
            if let Some(settings) = settings {
                let settings = match history_project_settings(
                    &next_document,
                    settings,
                    expected_settings.as_ref(),
                ) {
                    Ok(settings) => settings,
                    Err(detail) => return Ok(history_failure(&detail)),
                };
                match apply_timeline_project_settings(&mut next_document, &settings, true) {
                    Ok(change) => ops.extend(change.ops),
                    Err(detail) => return Ok(history_failure(&detail)),
                }
            }
            let patch = ProjectPatch { ops };
            let next_revision = ProjectRevision { counter, hash };
            next_document.revision = next_revision.clone();
            let result = TimelineEditResult::Applied {
                command_id: command_id.to_string(),
                next_revision,
                patch: patch.clone(),
                undo_token,
                document: next_document.clone(),
                history: None,
            };
            {
                let mut state = self.state.lock();
                state.document = next_document;
            }
            let emit_revision = match &result {
                TimelineEditResult::Applied { next_revision, .. } => next_revision.clone(),
                TimelineEditResult::Failed { .. } | TimelineEditResult::Unchanged { .. } => {
                    unreachable!("applied by construction")
                }
            };
            self.emit(SessionEvent::ProjectPatched {
                revision: emit_revision,
                patch,
            });
            Ok(result)
        })
    }
    /// Reserve a live job id before any host factory runs. Duplicate ids fail
    /// here without holding the registry lock across construction, so a
    /// reentrant factory cannot deadlock and a parallel export cannot acquire
    /// a second host for the same id.
    fn reserve_export_job(&self, job_id: &str) -> Result<ExportReservation, EngineError> {
        let mut registry = self.export_jobs.lock();
        {
            let state = self.state.lock();
            // Lock order: registry then state is shared with dispose's
            // transition->drain sequence, which never holds state while
            // acquiring the registry.
            if matches!(
                state.lifecycle,
                SessionLifecycleState::Disposing | SessionLifecycleState::Disposed
            ) {
                return Err(EngineError::new(
                    EngineErrorCode::SessionDisposed,
                    "session already disposed",
                )
                .with_detail("sessionId", self.session_id.clone()));
            }
            if state.provider_transitioning {
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    "provider transition in progress; retry export after it completes",
                ));
            }
        }
        if registry.contains_key(job_id) {
            return Err(EngineError::new(
                EngineErrorCode::ExportFailed,
                format!("export job already active: {job_id}"),
            )
            .with_detail("jobId", job_id.to_owned()));
        }
        registry.insert(job_id.to_owned(), RegisteredExport::Reserved);
        drop(registry);
        Ok(ExportReservation {
            registry: self.export_jobs.clone(),
            job_id: job_id.to_owned(),
            committed: false,
        })
    }
}

impl InMemoryHeadlessSession {
    async fn dispose_under_apply_lock(&self) -> Result<(), EngineError> {
        if self.state.lock().lifecycle == SessionLifecycleState::Disposed {
            return Ok(());
        }
        self.transition(SessionLifecycleState::Disposing);
        let mut first_error = None;
        let export_jobs: Vec<Arc<dyn ExportJob>> = {
            let mut registry = self.export_jobs.lock();
            registry
                .drain()
                .filter_map(|(_, entry)| match entry {
                    RegisteredExport::Live(job) => Some(job),
                    RegisteredExport::Reserved => None,
                })
                .collect()
        };
        for job in export_jobs {
            if let Err(error) = job.cancel().await {
                first_error.get_or_insert(error);
            }
            if let Err(error) = job.result().await {
                first_error.get_or_insert(error);
            }
        }
        if let Some(driver) = &self.render_driver {
            let frames: Vec<String> = self.state.lock().frames.iter().cloned().collect();
            for frame_id in frames {
                if let Err(error) = driver.release_frame(&self.session_id, &frame_id).await {
                    first_error.get_or_insert(error);
                }
            }
            if let Err(error) = driver.dispose_session(&self.session_id).await {
                first_error.get_or_insert(error);
            }
        }
        let mut leases = self.provider_leases.lock().await;
        for lease in leases.values() {
            if let Err(error) = lease.deactivate().await {
                first_error.get_or_insert(error);
            }
        }
        for lease in leases.values() {
            if let Err(error) = lease.dispose().await {
                first_error.get_or_insert(error);
            }
        }
        leases.clear();
        drop(leases);
        {
            let mut state = self.state.lock();
            state.media.clear();
            state.frames.clear();
            state.surfaces.clear();
            state.listeners.clear();
        }
        self.transition(SessionLifecycleState::Disposed);
        first_error.map_or(Ok(()), Err)
    }
}

impl HeadlessSession for InMemoryHeadlessSession {
    fn describe(&self) -> SessionDescriptor {
        let state = self.state.lock();
        SessionDescriptor {
            session_id: self.session_id.clone(),
            state: state.lifecycle,
            project_id: state.document.project_id.clone(),
            revision: state.document.revision.clone(),
            providers: state.providers.clone(),
            provider_resolution: state.provider_resolution.map(|startup| {
                // A startup fallback stays diagnosed while any capability is
                // still running the exact fallback lease captured at activation
                // and no explicit `project.set-provider` has superseded it.
                // Authored pins are irrelevant here, so a document with no
                // pins still reports the runtime fallback; no synthetic pin is
                // ever written into the document.
                let unresolved_fallback = startup.kind == ProviderResolutionKind::Fallback
                    && state
                        .startup_fallback_leases
                        .as_ref()
                        .is_some_and(|startup_fallback| {
                            state.providers.iter().any(|(capability, live)| {
                                startup_fallback.get(capability) == Some(&live.provider_id)
                                    && !state.explicit_provider_selections.contains(capability)
                            })
                        });
                SessionProviderResolution {
                    kind: if unresolved_fallback {
                        ProviderResolutionKind::Fallback
                    } else {
                        ProviderResolutionKind::Resolved
                    },
                    reason: if unresolved_fallback {
                        startup.reason
                    } else {
                        None
                    },
                    providers: state
                        .providers
                        .iter()
                        .map(|(capability, selection)| {
                            (capability.clone(), selection.provider_id.clone())
                        })
                        .collect(),
                }
            }),
        }
    }

    fn snapshot<'a>(&'a self) -> BoxedFuture<'a, ProjectDocument> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            Ok(self.state.lock().document.clone())
        })
    }

    fn attach_surface<'a>(&'a self, surface: RenderSurfaceDescriptor) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            if surface.width == 0 || surface.height == 0 || surface.version != 1 {
                return Err(EngineError::new(
                    EngineErrorCode::RenderFailed,
                    "invalid render surface descriptor",
                ));
            }
            self.state
                .lock()
                .surfaces
                .insert(surface.surface_id.clone(), surface);
            Ok(())
        })
    }

    fn detach_surface<'a>(&'a self, surface_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            self.state.lock().surfaces.remove(surface_id);
            Ok(())
        })
    }
    fn select_provider<'a>(
        &'a self,
        request: SelectProviderRequest,
    ) -> BoxedFuture<'a, ProjectCommandResult> {
        if let Err(error) = self.assert_not_disposed() {
            return Box::pin(async move { Err(error) });
        }
        let expected_revision = self.state.lock().document.revision.counter;
        let command_id = format!("select-{}", expected_revision + 1);
        // Boundary normalization: an explicit selection always records the
        // canonical identity, so acquisition, the resulting selection and its
        // patch agree even when a caller still holds a legacy id.
        let provider_id = match normalize_provider_id(&request.selection.provider_id) {
            Ok(provider_id) => provider_id.into_owned(),
            Err(error) => {
                return Box::pin(async move {
                    Ok(ProjectCommandResult::Failed(ProjectCommandFailure {
                        command_id,
                        error: provider_identity_failure(error),
                    }))
                });
            }
        };
        let mut payload = json!({
            "capability": request.capability,
            "providerId": provider_id,
            "capabilityVersion": request.selection.capability_version,
        });
        if let Some(config) = request.selection.config {
            payload["config"] = config;
        }
        self.apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectSetProvider,
            command_id: format!("select-{}", expected_revision + 1),
            expected_revision,
            payload,
        })
    }

    fn export(&self, request: ExportJobRequest) -> Arc<dyn ExportJob> {
        if let Err(error) = self.assert_not_disposed() {
            return Arc::new(crate::export_job::InMemoryExportJob::failed(
                request,
                serde_json::Value::Null,
                0,
                error,
            ));
        }
        let mut reservation = match self.reserve_export_job(&request.job_id) {
            Ok(reservation) => reservation,
            Err(error) => {
                return Arc::new(crate::export_job::InMemoryExportJob::failed(
                    request,
                    serde_json::Value::Null,
                    0,
                    error,
                ));
            }
        };
        let request_for_disposal = request.clone();
        // Export planning, driver validation and output naming bind to the
        // leases that actually execute, not to authored pins the runtime may
        // have fallen back from. The authored document is untouched.
        let snapshot = {
            let state = self.state.lock();
            let mut snapshot = state.document.clone();
            snapshot.providers = state.providers.clone();
            snapshot
        };
        let captured_revision = snapshot.revision.counter;
        let snapshot_value = match serde_json::to_value(&snapshot) {
            Ok(value) => value,
            Err(error) => {
                return Arc::new(crate::export_job::InMemoryExportJob::failed(
                    request,
                    serde_json::Value::Null,
                    captured_revision,
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("failed to capture export document: {error}"),
                    ),
                ));
            }
        };
        let requested_revision = request.document_revision.unwrap_or(captured_revision);
        if requested_revision != captured_revision {
            return Arc::new(crate::export_job::InMemoryExportJob::failed(
                request,
                snapshot_value,
                captured_revision,
                EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!(
                        "export document revision {requested_revision} does not match captured revision {captured_revision}"
                    ),
                ),
            ));
        }
        let Some(factory) = &self.export_driver_factory else {
            return Arc::new(crate::export_job::InMemoryExportJob::failed(
                request,
                snapshot_value,
                captured_revision,
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    "no asynchronous export host is attached to this session",
                ),
            ));
        };
        let plan_request = match crate::export_job::export_plan_request(&request, &snapshot) {
            Ok(plan_request) => plan_request,
            Err(error) => {
                return Arc::new(crate::export_job::InMemoryExportJob::failed(
                    request,
                    snapshot_value,
                    captured_revision,
                    error,
                ));
            }
        };
        let plan = match rimecut_timeline::build_export_plan(&plan_request) {
            Ok(plan) => plan,
            Err(error) => {
                return Arc::new(crate::export_job::InMemoryExportJob::failed(
                    request,
                    snapshot_value,
                    captured_revision,
                    EngineError::new(EngineErrorCode::ExportFailed, error.to_string()),
                ));
            }
        };
        let driver = match factory(&request, &plan, &snapshot_value) {
            Ok(driver) => driver,
            Err(error) => {
                return Arc::new(crate::export_job::InMemoryExportJob::failed(
                    request,
                    snapshot_value,
                    captured_revision,
                    error,
                ));
            }
        };
        let job: Arc<dyn ExportJob> =
            Arc::new(crate::export_job::InMemoryExportJob::with_async_driver(
                request,
                plan,
                snapshot_value,
                captured_revision,
                None,
                driver,
            ));
        if !reservation.commit(job.clone()) {
            // Dispose drained the reservation while the host was being built:
            // the job must not outlive the provider leases it would own.
            return Arc::new(crate::export_job::InMemoryExportJob::failed(
                request_for_disposal,
                serde_json::Value::Null,
                captured_revision,
                EngineError::new(EngineErrorCode::SessionDisposed, "session already disposed"),
            ));
        }
        Arc::new(TrackedExportJob {
            job,
            registry: self.export_jobs.clone(),
        })
    }

    fn open_media<'a>(&'a self, source: MediaSourceDescriptor) -> BoxedFuture<'a, MediaHandle> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            let mut state = self.state.lock();
            if state.media.contains_key(&source.media_id) {
                return Err(EngineError::new(
                    EngineErrorCode::MediaSourceUnreadable,
                    format!("media already open: {}", source.media_id),
                ));
            }
            let media_id = source.media_id.clone();
            state.media.insert(media_id.clone(), source);
            Ok(MediaHandle {
                media_id,
                descriptor_version: 1,
            })
        })
    }

    fn update_media_metadata<'a>(
        &'a self,
        media_id: &'a str,
        metadata: serde_json::Map<String, serde_json::Value>,
    ) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            let mut state = self.state.lock();
            let source = state.media.get_mut(media_id).ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::MediaSourceUnreadable,
                    format!("media not open: {media_id}"),
                )
            })?;
            match source
                .telemetry
                .get_or_insert_with(|| serde_json::Value::Object(Default::default()))
            {
                serde_json::Value::Object(fields) => fields.extend(metadata),
                value => *value = serde_json::Value::Object(metadata),
            }
            Ok(())
        })
    }

    fn close_media<'a>(&'a self, media_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            if self.state.lock().media.remove(media_id).is_none() {
                return Err(EngineError::new(
                    EngineErrorCode::MediaSourceUnreadable,
                    format!("media not open: {media_id}"),
                ));
            }
            Ok(())
        })
    }

    fn release_frame<'a>(&'a self, frame_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let _lock = self.apply_lock.lock().await;
            if !self.state.lock().frames.contains(frame_id) {
                return Ok(());
            }
            if let Some(driver) = &self.render_driver {
                driver.release_frame(&self.session_id, frame_id).await?;
            }
            self.state.lock().frames.remove(frame_id);
            Ok(())
        })
    }

    fn apply<'a>(&'a self, command: ProjectCommand) -> BoxedFuture<'a, ProjectCommandResult> {
        Box::pin(async move {
            let _lock = self.apply_lock.lock().await;
            // Task 0.3 idempotency: an APPLIED commandId replays its
            // cached result (no dispatch, no revision bump) when the
            // payload matches; the same id with a different payload is
            // a protocol violation, not a retry.
            let payload_key = canonical_json_string(&json!({
                "kind": command.kind,
                "payload": command.payload,
            }));
            {
                let state = self.state.lock();
                if let Some((_, cached_key, cached)) = state
                    .applied_commands
                    .iter()
                    .find(|(id, _, _)| *id == command.command_id)
                {
                    if cached_key != &payload_key {
                        return Ok(ProjectCommandResult::Failed(ProjectCommandFailure {
                            command_id: command.command_id.clone(),
                            error: EngineError::new(
                                EngineErrorCode::ProjectCommandRejected,
                                format!(
                                    "commandId {} was already applied with a different payload",
                                    command.command_id
                                ),
                            ),
                        }));
                    }
                    return Ok(cached.clone());
                }
            }
            self.assert_not_disposed()?;
            let (document_snapshot, expected_counter, previous_providers) = {
                let state = self.state.lock();
                (
                    state.document.clone(),
                    state.document.revision.counter,
                    state.providers.clone(),
                )
            };
            if command.expected_revision != expected_counter {
                return Ok(ProjectCommandResult::Failed(ProjectCommandFailure {
                    command_id: command.command_id.clone(),
                    error: EngineError::new(
                        EngineErrorCode::ProjectRevisionStale,
                        format!(
                            "expected revision {}, actual {}",
                            command.expected_revision, expected_counter
                        ),
                    ),
                }));
            }
            if command.kind == ProjectCommandKind::ProjectTransaction {
                return Ok(self.apply_project_transaction(
                    &command,
                    document_snapshot,
                    payload_key,
                ));
            }
            let _provider_transition = if matches!(
                command.kind,
                ProjectCommandKind::ProjectSetProvider
                    | ProjectCommandKind::ProjectSetProviders
                    | ProjectCommandKind::ProjectClearProvider
            ) {
                let registry = self.export_jobs.lock();
                let busy = registry.values().any(|entry| match entry {
                    RegisteredExport::Reserved => true,
                    RegisteredExport::Live(job) => matches!(
                        job.status(),
                        crate::session::ExportJobStatus::Queued
                            | crate::session::ExportJobStatus::Running
                    ),
                });
                if busy {
                    return Ok(ProjectCommandResult::Failed(ProjectCommandFailure {
                        command_id: command.command_id.clone(),
                        error: EngineError::new(
                            EngineErrorCode::ProjectCommandRejected,
                            "provider set is bound to an active export; wait for its terminal result",
                        ),
                    }));
                }
                self.state.lock().provider_transitioning = true;
                Some(ProviderTransitionGuard(self.state.clone()))
            } else {
                None
            };
            let handler_result = match dispatch(command.kind, &command, document_snapshot) {
                Ok(next) => next,
                Err(reason) => {
                    return Ok(ProjectCommandResult::Failed(ProjectCommandFailure {
                        command_id: command.command_id.clone(),
                        error: EngineError::new(
                            EngineErrorCode::ProjectCommandRejected,
                            reason.clone(),
                        )
                        .with_detail("cause", reason),
                    }));
                }
            };
            let next_revision = match self.next_revision(&command) {
                Ok(revision) => revision,
                Err(error) => {
                    return Ok(ProjectCommandResult::Failed(ProjectCommandFailure {
                        command_id: command.command_id.clone(),
                        error,
                    }));
                }
            };
            let provider_change = matches!(
                command.kind,
                ProjectCommandKind::ProjectSetProvider | ProjectCommandKind::ProjectSetProviders
            );
            let selections = if provider_change {
                provider_command_selections(&command)?
            } else {
                Vec::new()
            };
            let mut switched: Vec<(
                String,
                Option<Arc<dyn ProviderLease>>,
                Arc<dyn ProviderLease>,
            )> = Vec::new();
            if let Some(catalog) = &self.provider_catalog {
                let mut proposed = self.provider_leases.lock().await.clone();
                let mut affected_old_leases = Vec::<Arc<dyn ProviderLease>>::new();
                let mut activated = Vec::<Arc<dyn ProviderLease>>::new();
                let result: Result<(), EngineError> = async {
                    for capability in &selections {
                        let selection = handler_result
                            .document
                            .providers
                            .get(capability)
                            .ok_or_else(|| {
                                EngineError::new(
                                    EngineErrorCode::ProjectCommandRejected,
                                    "missing provider selection",
                                )
                            })?;
                        let old = proposed.get(capability).cloned();
                        if old.as_ref().is_some_and(|lease| {
                            lease.descriptor().provider_id == selection.provider_id
                        }) {
                            if old.as_ref().is_some_and(|lease| {
                                lease.descriptor().capability_version
                                    != selection.capability_version
                            }) {
                                return Err(EngineError::new(
                                    EngineErrorCode::ProviderUnavailable,
                                    "provider capability version mismatch",
                                ));
                            }
                            continue;
                        }
                        let candidate = catalog
                            .acquire_one(
                                crate::provider::ProviderAcquireContext {
                                    session_id: self.session_id.clone(),
                                    platform: self.platform.clone(),
                                },
                                capability,
                                &selection.provider_id,
                            )
                            .await?;
                        proposed.insert(capability.clone(), candidate.clone());
                        switched.push((capability.clone(), old, candidate.clone()));
                        if candidate.descriptor().capability_version != selection.capability_version
                        {
                            return Err(EngineError::new(
                                EngineErrorCode::ProviderUnavailable,
                                "provider capability version mismatch",
                            ));
                        }
                    }
                    validate_lease_compatibility(&proposed)?;
                    for (_, old, _) in &switched {
                        if let Some(old) = old {
                            affected_old_leases.push(old.clone());
                            old.drain().await?;
                        }
                    }
                    for (_, old, _) in &switched {
                        if let Some(old) = old {
                            old.deactivate().await?;
                        }
                    }
                    for (_, _, candidate) in &switched {
                        activated.push(candidate.clone());
                        candidate.activate().await?;
                    }
                    Ok(())
                }
                .await;
                if let Err(error) = result {
                    let mut cleanup_error = None;
                    for candidate in activated.iter().rev() {
                        if let Err(error) = candidate.drain().await {
                            cleanup_error.get_or_insert(error);
                        }
                        if let Err(error) = candidate.deactivate().await {
                            cleanup_error.get_or_insert(error);
                        }
                    }
                    for (_, _, candidate) in switched.iter().rev() {
                        if let Err(error) = candidate.dispose().await {
                            cleanup_error.get_or_insert(error);
                        }
                    }
                    let mut recovery_error = None;
                    for old in affected_old_leases {
                        if let Err(error) = old.activate().await {
                            recovery_error.get_or_insert(error);
                        }
                    }
                    let fatal = recovery_error.is_some();
                    let mut error =
                        provider_transition_failure(error, cleanup_error, recovery_error)
                            .with_detail("committed", false);
                    if fatal {
                        if let Err(disposal) = self.dispose_under_apply_lock().await {
                            error = error.with_detail("disposalError", disposal.message);
                        }
                    }
                    let failed = ProjectCommandResult::Failed(ProjectCommandFailure {
                        command_id: command.command_id.clone(),
                        error,
                    });
                    return Ok(if fatal {
                        self.cache_project_result(&command, payload_key, failed)
                    } else {
                        failed
                    });
                }
            }
            let mut document = handler_result.document;
            document.revision = next_revision.clone();
            {
                let mut state = self.state.lock();
                state.document = document.clone();
                // Keep the active set in step with explicit provider commands;
                // implicit runtime fallback never reaches this branch.
                match command.kind {
                    ProjectCommandKind::ProjectSetProvider
                    | ProjectCommandKind::ProjectSetProviders => {
                        for capability in &selections {
                            if let Some(selection) = document.providers.get(capability) {
                                state
                                    .providers
                                    .insert(capability.clone(), selection.clone());
                            }
                            state
                                .explicit_provider_selections
                                .insert(capability.clone());
                        }
                    }
                    ProjectCommandKind::ProjectClearProvider => {
                        if let Some(capability) =
                            command.payload.get("capability").and_then(Value::as_str)
                        {
                            state.providers.remove(capability);
                        }
                    }
                    _ => {}
                }
                state.edit_history.invalidate_missing_scenes(
                    document.scenes.iter().map(|scene| scene.scene_id.as_str()),
                );
            }
            let mut old_leases = Vec::new();
            {
                let mut leases = self.provider_leases.lock().await;
                for (capability, old, candidate) in switched {
                    leases.insert(capability, candidate);
                    if let Some(old) = old {
                        old_leases.push(old);
                    }
                }
            }
            self.emit(SessionEvent::ProjectPatched {
                revision: next_revision.clone(),
                patch: handler_result.patch.clone(),
            });
            let active_providers = self.state.lock().providers.clone();
            self.emit_provider_delta(&previous_providers, &active_providers);
            let mut disposal_failure = None;
            for old in old_leases {
                if let Err(error) = old.dispose().await {
                    disposal_failure.get_or_insert(error);
                }
            }
            if let Some(error) = disposal_failure {
                {
                    let disposal_error = self.dispose_under_apply_lock().await.err();
                    let mut failure = EngineError::new(
                        EngineErrorCode::ProviderRuntimeError,
                        "old provider disposal failed after provider switch commit",
                    )
                    .with_detail("cause", error.message)
                    .with_detail("committed", true)
                    .with_detail(
                        "revision",
                        serde_json::to_value(&next_revision).unwrap_or(Value::Null),
                    );
                    if let Some(cleanup_error) = disposal_error {
                        failure = failure.with_detail("cleanupError", cleanup_error.message);
                    }
                    let failed = ProjectCommandResult::Failed(ProjectCommandFailure {
                        command_id: command.command_id.clone(),
                        error: failure,
                    });
                    return Ok(self.cache_project_result(&command, payload_key, failed));
                }
            }
            let applied = ProjectCommandResult::Applied {
                command_id: command.command_id.clone(),
                next_revision,
                patch: handler_result.patch,
                document,
                undo_token: None,
                history: None,
            };
            // Task 0.3: memoise for replay (bounded LRU by insertion order).
            {
                let mut state = self.state.lock();
                state
                    .applied_commands
                    .retain(|(id, _, _)| *id != command.command_id);
                state.applied_commands.push_back((
                    command.command_id.clone(),
                    payload_key,
                    applied.clone(),
                ));
                while state.applied_commands.len() > APPLIED_COMMAND_LIMIT {
                    state.applied_commands.pop_front();
                }
            }
            Ok(applied)
        })
    }

    fn execute_edit<'a>(
        &'a self,
        command: TimelineEditCommand,
    ) -> BoxedFuture<'a, TimelineEditResult> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            let _lock = self.apply_lock.lock().await;
            self.assert_not_disposed()?;
            // No injected executor: contract default semantics.
            let Some(executor) = self.edit_executor.as_ref() else {
                return Ok(TimelineEditResult::Failed {
                    command_id: command.command_id().to_string(),
                    error: EngineError::new(
                        EngineErrorCode::EditCommandUnsupported,
                        "timeline edit executor not wired for this session".to_string(),
                    ),
                });
            };
            // Retry identity excludes the optimistic revision precondition but includes history policy.
            let records_history = command.records_history();
            let command_value = serde_json::to_value(&command).map_err(|error| {
                EngineError::new(EngineErrorCode::ProjectCommandRejected, error.to_string())
            })?;
            let payload_key = canonical_json_string(&json!({
                "kind": command.kind_tag(),
                "sceneId": command.scene_id(),
                "payload": command_value["payload"],
                "recordHistory": records_history,
            }));
            {
                let state = self.state.lock();
                if let Some((_, cached_key, cached)) = state
                    .applied_edit_commands
                    .iter()
                    .find(|(id, _, _)| *id == command.command_id())
                {
                    if cached_key != &payload_key {
                        return Ok(TimelineEditResult::Failed {
                            command_id: command.command_id().to_string(),
                            error: EngineError::new(
                                EngineErrorCode::ProjectCommandRejected,
                                format!(
                                    "commandId {} was already applied with a different payload",
                                    command.command_id()
                                ),
                            ),
                        });
                    }
                    return Ok(cached.clone());
                }
            }
            // Revision precondition first — identical to apply().
            let current = {
                let state = self.state.lock();
                state.document.clone()
            };
            if command.expected_revision() != current.revision.counter {
                return Ok(TimelineEditResult::Failed {
                    command_id: command.command_id().to_string(),
                    error: EngineError::new(
                        EngineErrorCode::ProjectRevisionStale,
                        format!(
                            "expected revision {}, actual {}",
                            command.expected_revision(),
                            current.revision.counter
                        ),
                    ),
                });
            }
            if let Err(error) = self
                .state
                .lock()
                .edit_history
                .validate_scene(command.scene_id())
            {
                return Ok(TimelineEditResult::Failed {
                    command_id: command.command_id().to_string(),
                    error,
                });
            }
            // Dispatch the SDK executor on a canonical-JSON draft.
            let draft = serde_json::to_value(&current).unwrap_or(Value::Null);
            let execution = executor.execute(&draft, &command).await;
            let (scene_id, scene_payload, related_scenes, project_settings) = match execution {
                EditExecution::Applied {
                    scene_id,
                    scene_payload,
                } => (scene_id, scene_payload, Vec::new(), None),
                EditExecution::AppliedWithSettings {
                    scene_id,
                    scene_payload,
                    project_settings,
                } => (scene_id, scene_payload, Vec::new(), Some(project_settings)),
                EditExecution::AppliedWithDocumentChanges {
                    scene_id,
                    scene_payload,
                    related_scenes,
                    project_settings,
                } => (scene_id, scene_payload, related_scenes, project_settings),
                EditExecution::Rejected { reason, detail } => {
                    let code = if matches!(
                        reason.as_str(),
                        "scene-not-found" | "element-not-found" | "payload-invalid"
                    ) {
                        EngineErrorCode::ProjectCommandRejected
                    } else {
                        EngineErrorCode::EditCommandUnsupported
                    };
                    return Ok(TimelineEditResult::Failed {
                        command_id: command.command_id().to_string(),
                        error: EngineError::new(code, detail).with_detail("reason", reason),
                    });
                }
            };
            if scene_id != command.scene_id() {
                return Ok(TimelineEditResult::Failed {
                    command_id: command.command_id().to_string(),
                    error: EngineError::new(
                        EngineErrorCode::ProjectCommandRejected,
                        "executor returned a different scene than the command target",
                    ),
                });
            }
            if !scene_payload.is_object()
                || scene_payload
                    .get("id")
                    .is_some_and(|id| id.as_str() != Some(scene_id.as_str()))
            {
                return Ok(TimelineEditResult::Failed {
                    command_id: command.command_id().to_string(),
                    error: EngineError::new(
                        EngineErrorCode::ProjectCommandRejected,
                        "executor returned a scene payload with a mismatched id",
                    ),
                });
            }
            let Some(scene_index) = current
                .scenes
                .iter()
                .position(|scene| scene.scene_id == scene_id)
            else {
                return Ok(TimelineEditResult::Failed {
                    command_id: command.command_id().to_string(),
                    error: EngineError::new(
                        EngineErrorCode::ProjectCommandRejected,
                        format!("scene {scene_id} vanished during edit"),
                    ),
                });
            };
            let related_updates =
                match validate_related_scene_updates(&current, &scene_id, &related_scenes) {
                    Ok(updates) => updates,
                    Err(error) => {
                        return Ok(TimelineEditResult::Failed {
                            command_id: command.command_id().to_string(),
                            error,
                        });
                    }
                };
            let mut document = current.clone();
            replace_stored_scene_payload(&mut document.scenes[scene_index].payload, scene_payload);
            let mut related_before = std::collections::BTreeMap::new();
            let mut related_after = std::collections::BTreeMap::new();
            let mut related_ops = Vec::with_capacity(related_updates.len());
            for (related_scene_index, related_scene_id, related_payload) in related_updates {
                related_before.insert(
                    related_scene_id.clone(),
                    current.scenes[related_scene_index].payload.clone(),
                );
                replace_stored_scene_payload(
                    &mut document.scenes[related_scene_index].payload,
                    related_payload,
                );
                related_after.insert(
                    related_scene_id,
                    document.scenes[related_scene_index].payload.clone(),
                );
                related_ops.push(ProjectPatchOp::Replace {
                    path: format!("/scenes/{related_scene_index}/payload"),
                    value: document.scenes[related_scene_index].payload.clone(),
                });
            }
            let settings_change = if let Some(settings) = project_settings {
                match apply_timeline_project_settings(&mut document, &settings, false) {
                    Ok(change) => Some(change),
                    Err(detail) => {
                        return Ok(TimelineEditResult::Failed {
                            command_id: command.command_id().to_string(),
                            error: EngineError::new(
                                EngineErrorCode::ProjectCommandRejected,
                                detail,
                            ),
                        });
                    }
                }
            } else {
                None
            };
            // The immutable executor input is the complete current document. Compare only
            // after every primary/related payload and settings delta has been validated.
            if rimecut_timeline::is_semantic_timeline_edit(&command_value)
                && serde_json::to_value(&document).is_ok_and(|candidate| {
                    canonical_json_string(&candidate) == canonical_json_string(&draft)
                })
            {
                let result = TimelineEditResult::Unchanged {
                    command_id: command.command_id().to_string(),
                    revision: current.revision.clone(),
                    document: current,
                    history: Some(self.state.lock().edit_history.history_state()),
                };
                let mut state = self.state.lock();
                state
                    .applied_edit_commands
                    .retain(|(id, _, _)| *id != command.command_id());
                state.applied_edit_commands.push_back((
                    command.command_id().to_string(),
                    payload_key,
                    result.clone(),
                ));
                while state.applied_edit_commands.len() > APPLIED_COMMAND_LIMIT {
                    state.applied_edit_commands.pop_front();
                }
                return Ok(result);
            }
            // Commit: next revision with hash over the edit envelope
            // (mirrors apply()'s hash inputs: commandId/kind/counter/
            // payload), swap document, emit, cache.
            let counter = match increment_revision_counter(current.revision.counter) {
                Ok(counter) => counter,
                Err(error) => {
                    return Ok(TimelineEditResult::Failed {
                        command_id: command.command_id().to_string(),
                        error,
                    });
                }
            };
            let hash_value = json!({
                "commandId": command.command_id(),
                "kind": command.kind_tag(),
                "counter": counter,
                "payload": command_value["payload"],
            });
            let hash = (self.hash_factory)(&canonical_json_string(&hash_value));
            let (before_settings, after_settings, settings_ops) = match settings_change {
                Some(change) => (Some(change.before), Some(change.after), change.ops),
                None => (None, None, Vec::new()),
            };
            document.revision = ProjectRevision { counter, hash };
            // Primary and related scenes and project settings share one patch/revision.
            let mut ops = vec![ProjectPatchOp::Replace {
                path: format!("/scenes/{scene_index}/payload"),
                value: document.scenes[scene_index].payload.clone(),
            }];
            ops.extend(related_ops);
            ops.extend(settings_ops);
            let patch = ProjectPatch { ops };
            let mut result = TimelineEditResult::Applied {
                command_id: command.command_id().to_string(),
                next_revision: document.revision.clone(),
                patch: patch.clone(),
                undo_token: format!("undo-{}", command.command_id()),
                document: document.clone(),
                history: None,
            };
            let before_payload = current.scenes[scene_index].payload.clone();
            let after_payload = document.scenes[scene_index].payload.clone();
            {
                let mut state = self.state.lock();
                if records_history {
                    state
                        .edit_history
                        .push(crate::edit_history::EditHistoryEntry {
                            undo_token: format!("undo-{}", command.command_id()),
                            command_ids: vec![command.command_id().to_string()],
                            scene_id: command.scene_id().to_string(),
                            before: before_payload,
                            after: after_payload,
                            related_before: (!related_before.is_empty()).then_some(related_before),
                            related_after: (!related_after.is_empty()).then_some(related_after),
                            before_settings,
                            after_settings,
                            merge_key: command.merge_key().map(str::to_string),
                            group_label: None,
                        })?;
                    if let (TimelineEditResult::Applied { undo_token, .. }, Some(top)) =
                        (&mut result, state.edit_history.peek_undo())
                    {
                        *undo_token = top.undo_token().to_string();
                    }
                } else {
                    state.edit_history.clear_redo();
                }
                if let TimelineEditResult::Applied { history, .. } = &mut result {
                    *history = Some(state.edit_history.history_state());
                }
                state.document = document;
                state
                    .applied_edit_commands
                    .retain(|(id, _, _)| *id != command.command_id());
                state.applied_edit_commands.push_back((
                    command.command_id().to_string(),
                    payload_key,
                    result.clone(),
                ));
                while state.applied_edit_commands.len() > APPLIED_COMMAND_LIMIT {
                    state.applied_edit_commands.pop_front();
                }
            }
            let emit_revision = match &result {
                TimelineEditResult::Applied { next_revision, .. } => next_revision.clone(),
                TimelineEditResult::Failed { .. } | TimelineEditResult::Unchanged { .. } => {
                    unreachable!("applied by construction")
                }
            };
            self.emit(SessionEvent::ProjectPatched {
                revision: emit_revision,
                patch,
            });
            Ok(result)
        })
    }

    /// Task 2.1: undo the last edit entry by re-applying its before
    /// payload as a fresh internal commit (new revision — monotonic,
    /// no time travel).
    fn undo_edit<'a>(&'a self) -> BoxedFuture<'a, TimelineEditResult> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            let _lock = self.apply_lock.lock().await;
            self.assert_not_disposed()?;
            let entry = self.state.lock().edit_history.peek_undo().cloned();
            let Some(entry) = entry else {
                return Ok(history_failure("nothing to undo"));
            };
            let mut result = match entry {
                HistoryEntry::Scene(entry) => {
                    self.reapply_scene_payload(
                        &entry.scene_id,
                        entry.before,
                        entry.related_before.unwrap_or_default(),
                        entry.before_settings,
                        entry.after,
                        entry.related_after.unwrap_or_default(),
                        entry.after_settings,
                        &format!("undo:{}", entry.undo_token),
                        entry.undo_token,
                    )
                    .await?
                }
                HistoryEntry::Document(entry) => {
                    self.reapply_document_delta(entry, DocumentDeltaDirection::Undo)
                }
            };
            if matches!(
                &result,
                TimelineEditResult::Applied { .. } | TimelineEditResult::Unchanged { .. }
            ) {
                let history = {
                    let mut state = self.state.lock();
                    let _ = state.edit_history.pop_undo();
                    state.edit_history.history_state()
                };
                set_timeline_history(&mut result, history);
            }
            Ok(result)
        })
    }

    /// Task 2.1: redo the last undone entry (any new edit cleared the
    /// branch — peek_redo returns None then).
    fn redo_edit<'a>(&'a self) -> BoxedFuture<'a, TimelineEditResult> {
        Box::pin(async move {
            self.assert_not_disposed()?;
            let _lock = self.apply_lock.lock().await;
            self.assert_not_disposed()?;
            let entry = self.state.lock().edit_history.peek_redo().cloned();
            let Some(entry) = entry else {
                return Ok(history_failure("nothing to redo"));
            };
            let mut result = match entry {
                HistoryEntry::Scene(entry) => {
                    self.reapply_scene_payload(
                        &entry.scene_id,
                        entry.after,
                        entry.related_after.unwrap_or_default(),
                        entry.after_settings,
                        entry.before,
                        entry.related_before.unwrap_or_default(),
                        entry.before_settings,
                        &format!("redo:{}", entry.undo_token),
                        entry.undo_token,
                    )
                    .await?
                }
                HistoryEntry::Document(entry) => {
                    self.reapply_document_delta(entry, DocumentDeltaDirection::Redo)
                }
            };
            if matches!(
                &result,
                TimelineEditResult::Applied { .. } | TimelineEditResult::Unchanged { .. }
            ) {
                let history = {
                    let mut state = self.state.lock();
                    let _ = state.edit_history.pop_redo();
                    state.edit_history.history_state()
                };
                set_timeline_history(&mut result, history);
            }
            Ok(result)
        })
    }

    fn begin_edit_group<'a>(&'a self, label: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let _lock = self.apply_lock.lock().await;
            self.assert_not_disposed()?;
            self.state.lock().edit_history.begin_edit_group(label)
        })
    }

    fn end_edit_group<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let _lock = self.apply_lock.lock().await;
            self.assert_not_disposed()?;
            self.state.lock().edit_history.end_edit_group();
            Ok(())
        })
    }

    fn render<'a>(&'a self, request: SessionRenderRequest) -> BoxedFuture<'a, SessionRenderResult> {
        Box::pin(async move {
            let _lock = self.apply_lock.lock().await;
            self.assert_not_disposed()?;
            if request.session_id != self.session_id || request.width == 0 || request.height == 0 {
                return Err(EngineError::new(
                    EngineErrorCode::RenderFailed,
                    "render request has an invalid Session identity or dimensions",
                ));
            }
            let (mut document, active_providers) = {
                let state = self.state.lock();
                if !state.surfaces.contains_key(&request.surface_id) {
                    return Err(EngineError::new(
                        EngineErrorCode::RenderFailed,
                        format!("render surface not attached: {}", request.surface_id),
                    ));
                }
                if state.lifecycle != SessionLifecycleState::Ready {
                    return Err(EngineError::new(
                        EngineErrorCode::SessionBusy,
                        format!("cannot render while {:?}", state.lifecycle),
                    ));
                }
                (state.document.clone(), state.providers.clone())
            };
            // The render driver names frame owners from the effective provider
            // set. Authored pins stay in the snapshot, but frame handles must
            // name the leases that actually execute the render.
            document.providers = active_providers.clone();
            if request.cancelled {
                return Err(EngineError::new(
                    EngineErrorCode::RenderCancelled,
                    "render aborted",
                ));
            }
            let driver = self.render_driver.as_ref().ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    "Session has no registered frame render provider",
                )
            })?;
            self.transition(SessionLifecycleState::Rendering);
            let rendered = driver.render(&document, &request).await;
            self.transition(SessionLifecycleState::Ready);
            let frames = rendered?;
            if frames.is_empty() {
                return Err(EngineError::new(
                    EngineErrorCode::RenderFailed,
                    "frame render provider returned no retained frame resources",
                ));
            }
            let valid = {
                let state = self.state.lock();
                frames.iter().enumerate().all(|(index, frame)| {
                    !frame.handle.frame_id.is_empty()
                        && !frame.handle.lifetime_token.is_empty()
                        && frame.handle.width > 0
                        && frame.handle.height > 0
                        && frame.handle.owner_provider_id == frame.provider_id
                        && !state.frames.contains(&frame.handle.frame_id)
                        && !frames[..index]
                            .iter()
                            .any(|previous| previous.handle.frame_id == frame.handle.frame_id)
                })
            };
            if !valid {
                for frame in &frames {
                    if !self.state.lock().frames.contains(&frame.handle.frame_id) {
                        let _ = driver
                            .release_frame(&self.session_id, &frame.handle.frame_id)
                            .await;
                    }
                }
                return Err(EngineError::new(
                    EngineErrorCode::RenderFailed,
                    "render provider returned invalid or reused frame handles",
                ));
            }
            self.state
                .lock()
                .frames
                .extend(frames.iter().map(|frame| frame.handle.frame_id.clone()));
            Ok(SessionRenderResult {
                session_id: self.session_id.clone(),
                surface_id: request.surface_id,
                revision: document.revision,
                frames,
                providers: Some(active_providers),
            })
        })
    }

    fn subscribe(&self, listener: SessionListener) -> SubscriptionHandle {
        let id = {
            let mut state = self.state.lock();
            state.listener_counter += 1;
            let id = state.listener_counter;
            state.listeners.push((id, listener));
            id
        };
        let state_ref = self.state.clone();
        SubscriptionHandle::new(move || {
            let mut state = state_ref.lock();
            state.listeners.retain(|(existing, _)| *existing != id);
        })
    }
    fn dispose<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            // Share the mutation queue so queued apply/execute operations
            // drain before disposal marks the session unavailable.
            let _lock = self.apply_lock.lock().await;
            self.dispose_under_apply_lock().await
        })
    }
}

struct HandlerOutput {
    document: ProjectDocument,
    patch: ProjectPatch,
}

fn dispatch(
    kind: ProjectCommandKind,
    command: &ProjectCommand,
    document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    match kind {
        ProjectCommandKind::ProjectOpen | ProjectCommandKind::ProjectClose => Ok(HandlerOutput {
            document,
            patch: ProjectPatch::default(),
        }),
        ProjectCommandKind::ProjectImportMedia => handle_import(command, document),
        ProjectCommandKind::ProjectRemoveMedia => handle_remove_media(command, document),
        ProjectCommandKind::ProjectRemoveScene => handle_remove_scene(command, document),
        ProjectCommandKind::ProjectSetProvider => handle_set_provider(command, document),
        ProjectCommandKind::ProjectSetProviders => handle_set_providers(command, document),
        ProjectCommandKind::ProjectClearProvider => handle_clear_provider(command, document),
        ProjectCommandKind::ProjectUpsertScene => handle_upsert_scene(command, document),
        ProjectCommandKind::ProjectCommitTimeline => handle_commit_timeline(command, document),
        ProjectCommandKind::ProjectReorderScenes => handle_reorder_scenes(command, document),
        ProjectCommandKind::ProjectSetCurrentScene => handle_set_current_scene(command, document),
        ProjectCommandKind::ProjectUpdateMetadata => handle_update_metadata(command, document),
        ProjectCommandKind::ProjectUpdateSettings => {
            let fields = [
                "frameRateNumerator",
                "frameRateDenominator",
                "width",
                "height",
                "background",
                "originalCanvasSize",
                "lastCustomCanvasSize",
                "canvasSizeMode",
                "extensions",
            ];
            let object = command
                .payload
                .as_object()
                .ok_or("payload must be an object")?;
            if let Some(key) = object.keys().find(|key| !fields.contains(&key.as_str())) {
                return Err(format!("settings key {key} is not supported"));
            }
            handle_update_settings(command, document)
        }
        ProjectCommandKind::ProjectMigrateSchema => handle_migrate_schema(command, document),
        ProjectCommandKind::ProjectTransaction => {
            Err("project.transaction requires the typed session transaction path".to_string())
        }
    }
}

fn handle_import(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let media_id = string_field(&command.payload, "mediaId")?;
    if document
        .media
        .iter()
        .any(|entry| entry.media_id == media_id)
    {
        return Err(format!("media \"{media_id}\" already exists"));
    }
    let descriptor_version = command
        .payload
        .get("descriptorVersion")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| "payload.descriptorVersion must be a finite number".to_string())?;
    let media = crate::ProjectMediaRef {
        media_id,
        descriptor_version,
        source: command
            .payload
            .get("source")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| format!("invalid media source: {error}"))?,
        metadata: command
            .payload
            .get("metadata")
            .cloned()
            .unwrap_or_else(|| json!({})),
        extra: Default::default(),
    };
    document.media.push(media.clone());
    let index = document.media.len() - 1;
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![ProjectPatchOp::Add {
                path: format!("/media/{index}"),
                value: serde_json::to_value(media).unwrap_or(Value::Null),
            }],
        },
    })
}

fn handle_remove_media(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let media_id = string_field(&command.payload, "mediaId")?;
    let index = document
        .media
        .iter()
        .position(|entry| entry.media_id == media_id)
        .ok_or_else(|| format!("media \"{media_id}\" not found"))?;
    document.media.remove(index);
    let mut ops = vec![ProjectPatchOp::Remove {
        path: format!("/media/{index}"),
    }];
    if let Some(values) = command.payload.get("scenes") {
        let values = values
            .as_array()
            .ok_or_else(|| "payload.scenes must be an array".to_string())?;
        document.scenes = values
            .iter()
            .map(scene_from_payload)
            .collect::<Result<Vec<_>, _>>()?;
        ops.push(ProjectPatchOp::Replace {
            path: "/scenes".into(),
            value: serde_json::to_value(&document.scenes).unwrap_or(Value::Null),
        });
    }
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch { ops },
    })
}

fn handle_remove_scene(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let scene_id = string_field(&command.payload, "sceneId")?;
    let index = document
        .scenes
        .iter()
        .position(|scene| scene.scene_id == scene_id)
        .ok_or_else(|| format!("scene \"{scene_id}\" not found"))?;
    document.scenes.remove(index);
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![ProjectPatchOp::Remove {
                path: format!("/scenes/{index}"),
            }],
        },
    })
}

fn handle_upsert_scene(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let mut scene = scene_from_payload(&command.payload)?;
    if let Some(index) = document
        .scenes
        .iter()
        .position(|s| s.scene_id == scene.scene_id)
    {
        scene.extra = document.scenes[index].extra.clone();
        document.scenes[index] = scene.clone();
        return Ok(HandlerOutput {
            document,
            patch: ProjectPatch {
                ops: vec![ProjectPatchOp::Replace {
                    path: format!("/scenes/{index}"),
                    value: serde_json::to_value(&scene).unwrap_or(Value::Null),
                }],
            },
        });
    }
    document.scenes.push(scene.clone());
    let index = document.scenes.len() - 1;
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![ProjectPatchOp::Add {
                path: format!("/scenes/{index}"),
                value: serde_json::to_value(&scene).unwrap_or(Value::Null),
            }],
        },
    })
}

fn handle_commit_timeline(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let values = command
        .payload
        .get("scenes")
        .and_then(Value::as_array)
        .filter(|scenes| !scenes.is_empty())
        .ok_or_else(|| "payload.scenes must be a non-empty array".to_string())?;
    let scenes = values
        .iter()
        .map(scene_from_payload)
        .collect::<Result<Vec<_>, _>>()?;
    let mut scene_ids = std::collections::HashSet::new();
    if scenes
        .iter()
        .any(|scene| !scene_ids.insert(scene.scene_id.clone()))
    {
        return Err("payload.scenes contains duplicate scene ids".into());
    }
    let mut ops = Vec::with_capacity(scenes.len());
    for mut scene in scenes {
        if let Some(index) = document
            .scenes
            .iter()
            .position(|candidate| candidate.scene_id == scene.scene_id)
        {
            scene.extra = document.scenes[index].extra.clone();
            document.scenes[index] = scene.clone();
            ops.push(ProjectPatchOp::Replace {
                path: format!("/scenes/{index}"),
                value: serde_json::to_value(scene).unwrap_or(Value::Null),
            });
        } else {
            document.scenes.push(scene.clone());
            ops.push(ProjectPatchOp::Add {
                path: format!("/scenes/{}", document.scenes.len() - 1),
                value: serde_json::to_value(scene).unwrap_or(Value::Null),
            });
        }
    }
    if has_settings_payload(&command.payload) {
        let settings = handle_update_settings(command, document)?;
        document = settings.document;
        ops.extend(settings.patch.ops);
    }
    if let Some(value) = command.payload.get("durationMicroseconds") {
        let duration = value
            .as_u64()
            .filter(|duration| *duration <= 9_007_199_254_740_991)
            .ok_or_else(|| {
                "durationMicroseconds must be non-negative integer microseconds".to_string()
            })?;
        document.timeline.duration_us = duration;
        ops.push(ProjectPatchOp::Replace {
            path: "/timeline/durationMicroseconds".into(),
            value: serde_json::json!(duration),
        });
    }
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch { ops },
    })
}

fn has_settings_payload(payload: &Value) -> bool {
    [
        "frameRateNumerator",
        "frameRateDenominator",
        "width",
        "height",
        "background",
        "originalCanvasSize",
        "lastCustomCanvasSize",
        "canvasSizeMode",
        "extensions",
    ]
    .iter()
    .any(|key| payload.get(key).is_some())
}

fn provider_command_selections(command: &ProjectCommand) -> Result<Vec<String>, EngineError> {
    let keys = if command.kind == ProjectCommandKind::ProjectSetProviders {
        command
            .payload
            .get("providers")
            .and_then(Value::as_object)
            .map(|providers| providers.keys().cloned().collect::<Vec<_>>())
    } else {
        command
            .payload
            .get("capability")
            .and_then(Value::as_str)
            .map(|key| vec![key.to_owned()])
    };
    let mut keys = keys.ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::ProjectCommandRejected,
            "invalid provider selections",
        )
    })?;
    keys.sort();
    Ok(keys)
}

fn handle_set_providers(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let providers = command
        .payload
        .get("providers")
        .and_then(Value::as_object)
        .ok_or("providers must be an object")?;
    if providers.is_empty() {
        return Err("provider set must not be empty".into());
    }
    let mut keys: Vec<_> = providers.keys().collect();
    keys.sort();
    let mut ops = Vec::new();
    for capability in keys {
        let mut payload = providers[capability]
            .as_object()
            .cloned()
            .ok_or("provider selection must be an object")?;
        payload.insert("capability".into(), Value::String(capability.clone()));
        let next = handle_set_provider(
            &ProjectCommand {
                payload: Value::Object(payload),
                ..command.clone()
            },
            document,
        )?;
        document = next.document;
        ops.extend(next.patch.ops);
    }
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch { ops },
    })
}

fn handle_set_provider(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let capability = string_field(&command.payload, "capability")?;
    let provider_id = normalize_provider_id(&string_field(&command.payload, "providerId")?)
        .map_err(|error| error.to_string())?
        .into_owned();
    let capability_version = optional_string_field(&command.payload, "capabilityVersion")?
        .unwrap_or_else(|| "v1".to_string());
    let extra = document
        .providers
        .get(&capability)
        .filter(|old| {
            old.provider_id == provider_id && old.capability_version == capability_version
        })
        .map(|old| old.extra.clone())
        .unwrap_or_default();
    let selection = ProviderSelection {
        provider_id,
        capability_version,
        config: command.payload.get("config").cloned(),
        extra,
    };
    let existed = document.providers.contains_key(&capability);
    document
        .providers
        .insert(capability.clone(), selection.clone());
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![if existed {
                ProjectPatchOp::Replace {
                    path: format!("/providers/{}", escape_pointer(&capability)),
                    value: serde_json::to_value(&selection).unwrap_or(Value::Null),
                }
            } else {
                ProjectPatchOp::Add {
                    path: format!("/providers/{}", escape_pointer(&capability)),
                    value: serde_json::to_value(&selection).unwrap_or(Value::Null),
                }
            }],
        },
    })
}

fn handle_clear_provider(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let capability = string_field(&command.payload, "capability")?;
    if document.providers.remove(&capability).is_none() {
        return Err(format!("no provider selection for \"{capability}\""));
    }
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![ProjectPatchOp::Remove {
                path: format!("/providers/{}", escape_pointer(&capability)),
            }],
        },
    })
}
fn handle_reorder_scenes(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let scene_ids = command
        .payload
        .get("sceneIds")
        .and_then(Value::as_array)
        .ok_or_else(|| "sceneIds must be an array".to_string())?;
    if scene_ids.len() != document.scenes.len() {
        return Err("sceneIds must contain every scene exactly once".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut reordered = Vec::with_capacity(scene_ids.len());
    for (order, scene_id) in scene_ids.iter().enumerate() {
        let scene_id = scene_id
            .as_str()
            .ok_or_else(|| "sceneIds entries must be strings".to_string())?;
        if !seen.insert(scene_id.to_string()) {
            return Err("sceneIds contains duplicates".into());
        }
        let mut scene = document
            .scenes
            .iter()
            .find(|scene| scene.scene_id == scene_id)
            .cloned()
            .ok_or_else(|| format!("scene \"{scene_id}\" not found"))?;
        let object = scene
            .payload
            .as_object_mut()
            .ok_or_else(|| "scene payload must be an object".to_string())?;
        object.insert("order".into(), Value::from(order as u64));
        reordered.push(scene);
    }
    let value = serde_json::to_value(&reordered).unwrap_or(Value::Null);
    document.scenes = reordered;
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![ProjectPatchOp::Replace {
                path: "/scenes".into(),
                value,
            }],
        },
    })
}

fn handle_set_current_scene(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let scene_id = string_field(&command.payload, "sceneId")?;
    if !document
        .scenes
        .iter()
        .any(|scene| scene.scene_id == scene_id)
    {
        return Err(format!("scene \"{scene_id}\" not found"));
    }
    let existed = document.current_scene_id.is_some();
    document.current_scene_id = Some(scene_id.clone());
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![if existed {
                ProjectPatchOp::Replace {
                    path: "/currentSceneId".into(),
                    value: Value::String(scene_id),
                }
            } else {
                ProjectPatchOp::Add {
                    path: "/currentSceneId".into(),
                    value: Value::String(scene_id),
                }
            }],
        },
    })
}

fn handle_update_settings(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    if let Some(value) = command.payload.get("frameRateNumerator") {
        document.timeline.frame_rate_numerator = positive_u32(value, "frameRateNumerator")?;
    }
    if let Some(value) = command.payload.get("frameRateDenominator") {
        document.timeline.frame_rate_denominator = positive_u32(value, "frameRateDenominator")?;
    }
    let mut render =
        document
            .render_settings
            .unwrap_or(crate::project_document::ProjectRenderSettings {
                width: 1920,
                height: 1080,
                background: json!({ "type": "color", "color": "#000000" }),
                original_canvas_size: None,
                last_custom_canvas_size: None,
                canvas_size_mode: None,
                extensions: None,
                extra: Default::default(),
            });
    if let Some(value) = command.payload.get("width") {
        render.width = positive_u32(value, "width")?;
    }
    if let Some(value) = command.payload.get("height") {
        render.height = positive_u32(value, "height")?;
    }
    if let Some(value) = command.payload.get("background") {
        if !value.is_object() {
            return Err("background must be an object".into());
        }
        render.background = value.clone();
    }
    if let Some(value) = command.payload.get("originalCanvasSize") {
        render.original_canvas_size = Some(
            serde_json::from_value(value.clone())
                .map_err(|e| format!("originalCanvasSize: {e}"))?,
        );
    }
    if let Some(value) = command.payload.get("lastCustomCanvasSize") {
        render.last_custom_canvas_size = Some(
            serde_json::from_value(value.clone())
                .map_err(|e| format!("lastCustomCanvasSize: {e}"))?,
        );
    }
    if let Some(value) = command.payload.get("canvasSizeMode") {
        render.canvas_size_mode = Some(
            serde_json::from_value(value.clone()).map_err(|e| format!("canvasSizeMode: {e}"))?,
        );
    }
    if let Some(value) = command.payload.get("extensions") {
        render.extensions =
            Some(serde_json::from_value(value.clone()).map_err(|e| format!("extensions: {e}"))?);
    }
    let timeline_value = serde_json::to_value(&document.timeline).unwrap_or(Value::Null);
    let render_value = serde_json::to_value(&render).unwrap_or(Value::Null);
    validate_render_settings(&render_value)?;
    document.render_settings = Some(render);
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![
                ProjectPatchOp::Replace {
                    path: "/timeline".into(),
                    value: timeline_value,
                },
                ProjectPatchOp::Replace {
                    path: "/renderSettings".into(),
                    value: render_value,
                },
            ],
        },
    })
}

fn positive_u32(value: &Value, name: &str) -> Result<u32, String> {
    value
        .as_u64()
        .and_then(|number| u32::try_from(number).ok())
        .filter(|number| *number > 0)
        .ok_or_else(|| format!("{name} must be a positive u32 integer"))
}

fn handle_update_metadata(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let mut metadata = serde_json::to_value(&document.metadata).map_err(|e| e.to_string())?;
    let object = metadata
        .as_object_mut()
        .ok_or_else(|| "metadata must be an object".to_string())?;
    let updates = command
        .payload
        .as_object()
        .ok_or_else(|| "payload must be an object".to_string())?;
    for (key, value) in updates {
        object.insert(key.clone(), value.clone());
    }
    document.metadata = serde_json::from_value(metadata).map_err(|e| e.to_string())?;
    let next = serde_json::to_value(&document.metadata).unwrap_or(Value::Null);
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![ProjectPatchOp::Replace {
                path: "/metadata".to_string(),
                value: next,
            }],
        },
    })
}

fn handle_migrate_schema(
    command: &ProjectCommand,
    mut document: ProjectDocument,
) -> Result<HandlerOutput, String> {
    let target = command
        .payload
        .get("targetSchemaVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| "payload.targetSchemaVersion must be a non-negative integer".to_string())?
        as u32;
    if target < document.schema_version {
        return Err("cannot migrate to a lower schema version".to_string());
    }
    document.schema_version = target;
    Ok(HandlerOutput {
        document,
        patch: ProjectPatch {
            ops: vec![ProjectPatchOp::Replace {
                path: "/schemaVersion".to_string(),
                value: Value::from(target),
            }],
        },
    })
}

struct SettingsChange {
    before: Value,
    after: Value,
    ops: Vec<ProjectPatchOp>,
}

fn history_project_settings(
    document: &ProjectDocument,
    mut desired: Value,
    expected: Option<&Value>,
) -> Result<Value, String> {
    let Some(target) = desired.get("renderSettings").cloned() else {
        return Ok(desired);
    };
    let source = expected
        .and_then(|settings| settings.get("renderSettings"))
        .cloned()
        .unwrap_or(Value::Null);
    let current = document
        .render_settings
        .as_ref()
        .map(serde_json::to_value)
        .transpose()
        .map_err(|error| error.to_string())?
        .unwrap_or(Value::Null);
    if target.is_null() || source.is_null() {
        if canonical_json_string(&current) != canonical_json_string(&source) {
            return Err("render settings changed outside timeline edit history".into());
        }
        return Ok(desired);
    }
    let target = target.as_object().ok_or("invalid stored render settings")?;
    let source = source
        .as_object()
        .ok_or("invalid expected render settings")?;
    let mut merged = current
        .as_object()
        .ok_or("render settings removed outside timeline edit history")?
        .clone();
    for key in target.keys().chain(source.keys()) {
        if target.get(key) == source.get(key) {
            continue;
        }
        if let Some(value) = target.get(key) {
            merged.insert(key.clone(), value.clone());
        } else {
            merged.remove(key);
        }
    }
    desired["renderSettings"] = Value::Object(merged);
    Ok(desired)
}

fn apply_timeline_project_settings(
    document: &mut ProjectDocument,
    settings: &Value,
    allow_removal: bool,
) -> Result<SettingsChange, String> {
    let object = settings
        .as_object()
        .ok_or_else(|| "projectSettings must be an object".to_string())?;
    for key in object.keys() {
        if !matches!(
            key.as_str(),
            "frameRateNumerator"
                | "frameRateDenominator"
                | "durationMicroseconds"
                | "renderSettings"
        ) {
            return Err(format!("projectSettings key {key} is not supported"));
        }
    }
    for key in ["frameRateNumerator", "frameRateDenominator"] {
        if let Some(value) = object.get(key) {
            let valid = value
                .as_u64()
                .is_some_and(|number| number > 0 && number <= u32::MAX as u64);
            if !valid {
                return Err(format!("{key} must be a positive u32"));
            }
        }
    }
    let duration = object
        .get("durationMicroseconds")
        .map(|value| {
            value
                .as_u64()
                .filter(|duration| *duration <= 9_007_199_254_740_991)
                .ok_or_else(|| {
                    "durationMicroseconds must be a non-negative safe integer".to_string()
                })
        })
        .transpose()?;
    if let Some(render) = object.get("renderSettings") {
        if render.is_null() {
            if !allow_removal {
                return Err("renderSettings cannot be null for a normal edit".to_string());
            }
        } else {
            validate_render_settings(render)?;
        }
    }
    let mut before = serde_json::Map::new();
    let mut after = serde_json::Map::new();
    let mut ops = Vec::new();
    if let Some(value) = object.get("frameRateNumerator") {
        let old = json!(document.timeline.frame_rate_numerator);
        if old != *value {
            before.insert("frameRateNumerator".into(), old);
            after.insert("frameRateNumerator".into(), value.clone());
            document.timeline.frame_rate_numerator = positive_u32(value, "frameRateNumerator")?;
            ops.push(ProjectPatchOp::Replace {
                path: "/timeline/frameRateNumerator".into(),
                value: value.clone(),
            });
        }
    }
    if let Some(value) = object.get("frameRateDenominator") {
        let old = json!(document.timeline.frame_rate_denominator);
        if old != *value {
            before.insert("frameRateDenominator".into(), old);
            after.insert("frameRateDenominator".into(), value.clone());
            document.timeline.frame_rate_denominator = positive_u32(value, "frameRateDenominator")?;
            ops.push(ProjectPatchOp::Replace {
                path: "/timeline/frameRateDenominator".into(),
                value: value.clone(),
            });
        }
    }
    if let Some(duration) = duration {
        if document.timeline.duration_us != duration {
            before.insert(
                "durationMicroseconds".into(),
                json!(document.timeline.duration_us),
            );
            after.insert("durationMicroseconds".into(), json!(duration));
            document.timeline.duration_us = duration;
            ops.push(ProjectPatchOp::Replace {
                path: "/timeline/durationMicroseconds".into(),
                value: json!(duration),
            });
        }
    }
    if let Some(value) = object.get("renderSettings") {
        let old = document
            .render_settings
            .as_ref()
            .map(|render| serde_json::to_value(render).unwrap_or(Value::Null))
            .unwrap_or(Value::Null);
        if old != *value {
            before.insert("renderSettings".into(), old.clone());
            after.insert("renderSettings".into(), value.clone());
            if value.is_null() {
                document.render_settings = None;
                ops.push(ProjectPatchOp::Remove {
                    path: "/renderSettings".into(),
                });
            } else {
                document.render_settings = Some(
                    serde_json::from_value(value.clone())
                        .map_err(|error| format!("invalid renderSettings: {error}"))?,
                );
                ops.push(if old.is_null() {
                    ProjectPatchOp::Add {
                        path: "/renderSettings".into(),
                        value: value.clone(),
                    }
                } else {
                    ProjectPatchOp::Replace {
                        path: "/renderSettings".into(),
                        value: value.clone(),
                    }
                });
            }
        }
    }
    Ok(SettingsChange {
        before: Value::Object(before),
        after: Value::Object(after),
        ops,
    })
}

fn validate_render_settings(value: &Value) -> Result<(), String> {
    let object = value
        .as_object()
        .ok_or_else(|| "renderSettings must be an object or null".to_string())?;
    for key in ["width", "height"] {
        if !object
            .get(key)
            .and_then(Value::as_u64)
            .is_some_and(|n| n > 0 && n <= u32::MAX as u64)
        {
            return Err(format!("renderSettings.{key} must be a positive u32"));
        }
    }
    if !object.get("background").is_some_and(Value::is_object) {
        return Err("renderSettings.background must be an object".to_string());
    }
    for key in ["originalCanvasSize", "lastCustomCanvasSize"] {
        if let Some(size) = object.get(key) {
            if size.is_null() {
                continue;
            }
            let size = size
                .as_object()
                .ok_or_else(|| format!("{key} must be an object or null"))?;
            for dimension in ["width", "height"] {
                if !size
                    .get(dimension)
                    .and_then(Value::as_u64)
                    .is_some_and(|n| n > 0 && n <= u32::MAX as u64)
                {
                    return Err(format!("{key}.{dimension} must be a positive u32"));
                }
            }
        }
    }
    if object
        .get("canvasSizeMode")
        .is_some_and(|mode| !matches!(mode.as_str(), Some("preset" | "custom")))
    {
        return Err("canvasSizeMode must be preset or custom".into());
    }
    if object
        .get("extensions")
        .is_some_and(|extensions| !extensions.is_object())
    {
        return Err("renderSettings.extensions must be an object".into());
    }
    Ok(())
}

fn scene_from_payload(payload: &Value) -> Result<ProjectSceneRef, String> {
    let object = payload
        .as_object()
        .ok_or_else(|| "payload must be an object".to_string())?;
    let scene_id = object
        .get("sceneId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "payload.sceneId must be a non-empty string".to_string())?;
    let owner_feature_id = object
        .get("ownerFeatureId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "payload.ownerFeatureId must be a non-empty string".to_string())?;
    let payload_schema_version = object
        .get("payloadSchemaVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| "payload.payloadSchemaVersion must be a number".to_string())?
        as u32;
    let payload_hash = object
        .get("payloadHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "payload.payloadHash must be a non-empty string".to_string())?;
    let scene_payload = object
        .get("scenePayload")
        .cloned()
        .unwrap_or_else(|| Value::Object(Default::default()));
    Ok(ProjectSceneRef {
        scene_id: scene_id.to_string(),
        owner_feature_id: owner_feature_id.to_string(),
        payload_schema_version,
        payload_hash: payload_hash.to_string(),
        payload: scene_payload,
        extra: Default::default(),
    })
}

fn string_field(payload: &Value, name: &str) -> Result<String, String> {
    payload
        .get(name)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("payload.{name} must be a non-empty string"))
}

fn optional_string_field(payload: &Value, name: &str) -> Result<Option<String>, String> {
    match payload.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if !s.is_empty() => Ok(Some(s.clone())),
        _ => Err(format!(
            "payload.{name} must be a non-empty string when set"
        )),
    }
}

fn escape_pointer(segment: &str) -> String {
    segment.replace('~', "~0").replace('/', "~1")
}

fn merge_user_providers(
    mut document: ProjectDocument,
    user_providers: ProviderSet,
) -> ProjectDocument {
    for (capability, selection) in user_providers {
        document.providers.entry(capability).or_insert(selection);
    }
    document
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

fn transaction_error(rejection: ProjectTransactionRejection) -> EngineError {
    let mut error = EngineError::new(EngineErrorCode::ProjectCommandRejected, rejection.detail)
        .with_detail("reason", rejection.reason);
    if let Some(index) = rejection.operation_index {
        error = error.with_detail("operationIndex", index as u64);
    }
    error
}

fn document_delta_patch(delta: &DocumentDelta) -> ProjectPatch {
    ProjectPatch {
        ops: delta
            .changes
            .iter()
            .map(|change| match change.after.value() {
                Some(value) if change.before.is_present() => ProjectPatchOp::Replace {
                    path: change.path.clone(),
                    value: value.clone(),
                },
                Some(value) => ProjectPatchOp::Add {
                    path: change.path.clone(),
                    value: value.clone(),
                },
                None => ProjectPatchOp::Remove {
                    path: change.path.clone(),
                },
            })
            .collect(),
    }
}

fn set_timeline_history(
    result: &mut TimelineEditResult,
    state: crate::edit_history::SessionHistoryState,
) {
    match result {
        TimelineEditResult::Applied { history, .. }
        | TimelineEditResult::Unchanged { history, .. } => *history = Some(state),
        TimelineEditResult::Failed { .. } => {}
    }
}
