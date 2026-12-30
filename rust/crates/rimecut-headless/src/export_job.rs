//! Shared export action authority for native and Web hosts.
//!
//! Rust owns the bound revision, schedule, timestamp domains, progress,
//! cancellation/drain and terminal result. Hosts only render, encode and write.

use crate::engine_error::{EngineError, EngineErrorCode};
use crate::provider::ProviderSetLease;
use crate::session::{
    BoxedFuture, ExportJob, ExportJobRequest, ExportJobStatus, ExportOutput, ExportProgressUpdate,
    ExportResult, ExportResultStatus, SubscriptionHandle,
};
use parking_lot::Mutex;
use rimecut_timeline::{ExportPlan, export_audio_windows, export_frame_time, ticks_to_micros};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::Notify;

pub(crate) fn export_plan_request(
    request: &ExportJobRequest,
    document: &crate::project_document::ProjectDocument,
) -> Result<rimecut_timeline::ExportPlanRequest, EngineError> {
    let config = request.encoder_config.as_ref();
    let configured_fps = config
        .and_then(|value| value.get("fps"))
        .and_then(Value::as_object);
    let fps = if let Some(fps) = configured_fps {
        let numerator = fps
            .get("numerator")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        let denominator = fps
            .get("denominator")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        match (numerator, denominator) {
            (Some(numerator), Some(denominator)) => rimecut_timeline::ExportFrameRate {
                numerator,
                denominator,
            },
            _ => {
                return Err(export_error(
                    "export fps must contain unsigned numerator and denominator",
                ));
            }
        }
    } else {
        rimecut_timeline::ExportFrameRate {
            numerator: document.timeline.frame_rate_numerator,
            denominator: document.timeline.frame_rate_denominator,
        }
    };
    if request.start_us < 0 || request.end_us < request.start_us {
        return Err(export_error("export range must be nonnegative and ordered"));
    }
    let duration_us = request.end_us - request.start_us;
    let duration_ticks = i64::try_from(
        (i128::from(duration_us) * i128::from(time::TICKS_PER_SECOND) + 500_000) / 1_000_000,
    )
    .map_err(|_| export_error("export duration exceeds media-time range"))?;
    let include_audio = config
        .and_then(|value| value.get("includeAudio"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let sample_rate = include_audio.then(|| {
        config
            .and_then(|value| value.get("audioSampleRate"))
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .unwrap_or(document.timeline.sample_rate)
    });
    Ok(rimecut_timeline::ExportPlanRequest {
        payload_version: 1,
        duration_ticks,
        fps,
        sample_rate,
        audio_window_size_ms: sample_rate.map(|_| {
            config
                .and_then(|value| value.get("audioWindowSizeMs"))
                .and_then(Value::as_u64)
                .unwrap_or(250)
        }),
        include_tail_frame: config
            .and_then(|value| value.get("includeTailFrame"))
            .and_then(Value::as_bool)
            .unwrap_or(true),
    })
}

/// Absolute timeline addresses and zero-based output PTS must not be conflated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportStep {
    Frame {
        index: i64,
        ticks: i64,
        pts_us: i64,
        duration_us: i64,
    },
    AudioWindow {
        index: usize,
        start_sample: u64,
        sample_count: u64,
        sample_rate: u32,
        start_us: i64,
        end_us: i64,
        pts_us: i64,
    },
}

/// Finalize reports the total committed sink size, not an estimated byte count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExportStepResult {
    pub bytes_written: u64,
}

impl ExportStepResult {
    pub const fn bytes(bytes_written: u64) -> Self {
        Self { bytes_written }
    }
}

/// Actual host IO. Drain must join pending operations and remove partial output.
pub trait AsyncExportJobDriver: Send + Sync {
    /// Identity compared with the document codec selection and any supplied
    /// codec lease before initialize; mismatches fail without host IO.
    fn provider_id(&self) -> &str;
    fn initialize<'a>(&'a self, document_snapshot: &'a Value) -> BoxedFuture<'a, ExportStepResult>;
    fn drive<'a>(
        &'a self,
        step: ExportStep,
        document_snapshot: &'a Value,
    ) -> BoxedFuture<'a, ExportStepResult>;
    fn finalize<'a>(&'a self, document_snapshot: &'a Value) -> BoxedFuture<'a, ExportStepResult>;
    fn request_cancel(&self);
    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()>;
}

pub type ExportJobDriverFactory = Arc<
    dyn Fn(
            &ExportJobRequest,
            &ExportPlan,
            &Value,
        ) -> Result<Arc<dyn AsyncExportJobDriver>, EngineError>
        + Send
        + Sync,
>;

struct JobState {
    status: ExportJobStatus,
    processed_us: i64,
    total_us: i64,
    error: Option<EngineError>,
    listeners: Vec<(u64, Arc<dyn Fn(ExportProgressUpdate) + Send + Sync>)>,
    listener_counter: u64,
    result: Option<ExportResult>,
    /// Cancellation is a single decision shared with the terminal publication:
    /// either it is accepted before a finalize commit (and forces a drain), or
    /// the commit closes it and later cancels only wait.
    cancel_accepted: bool,
    committed: bool,
}

/// Native pump of the same controller exposed to Web through wasm-bindgen.
pub struct InMemoryExportJob {
    request: ExportJobRequest,
    document_snapshot: Arc<Value>,
    document_revision: u64,
    provider_set: Option<ProviderSetLease>,
    driver: Option<Arc<dyn AsyncExportJobDriver>>,
    controller: Mutex<Option<ExportJobController>>,
    state: Arc<Mutex<JobState>>,
    started: AtomicBool,
    driver_cancel_requested: AtomicBool,
    terminal: Notify,
}

fn selected_codec_provider(document_snapshot: &Value) -> Option<&str> {
    document_snapshot
        .get("providers")
        .and_then(|providers| providers.get("runtime.media.codec/v1"))
        .and_then(|selection| selection.get("providerId"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

/// The driver, the document selection and the supplied codec lease must name
/// one identity before the driver is initialized. A host that deliberately
/// injects an explicit driver without a document selection is accepted when
/// there is nothing to compare. An explicit non-web `encoderConfig.backend`
/// (`"native"` or a concrete provider ID such as
/// `"org.rimecut.native-windows"`) permits independent hardware encoding while
/// the session's decode provider stays on WebCodecs (or another codec); when a
/// concrete provider ID is requested, the driver must match that requested
/// identity.
fn provider_identity_mismatch(
    request: &ExportJobRequest,
    document_snapshot: &Value,
    provider_set: Option<&ProviderSetLease>,
    driver_provider_id: &str,
) -> Option<EngineError> {
    let requested_backend = request
        .encoder_config
        .as_ref()
        .and_then(|config| config.get("backend"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|backend| !backend.is_empty());
    match requested_backend {
        Some("native") => return None,
        Some(requested) if requested != "web" => {
            if requested != driver_provider_id {
                return Some(EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    format!(
                        "export driver provider \"{driver_provider_id}\" does not match requested codec provider \"{requested}\""
                    ),
                ));
            }
            return None;
        }
        _ => {}
    }
    if let Some(selected) = selected_codec_provider(document_snapshot) {
        if selected != driver_provider_id {
            return Some(EngineError::new(
                EngineErrorCode::ProviderUnavailable,
                format!(
                    "export driver provider \"{driver_provider_id}\" does not match selected codec provider \"{selected}\""
                ),
            ));
        }
    }
    let leased = provider_set
        .and_then(|provider_set| provider_set.leases().get("runtime.media.codec/v1"))
        .map(|lease| lease.descriptor().provider_id.as_str());
    if let Some(leased) = leased {
        if leased != driver_provider_id {
            return Some(EngineError::new(
                EngineErrorCode::ProviderUnavailable,
                format!(
                    "export driver provider \"{driver_provider_id}\" does not match leased codec provider \"{leased}\""
                ),
            ));
        }
    }
    None
}

fn bound_revision_error(
    request: &ExportJobRequest,
    document_snapshot: &Value,
    document_revision: u64,
) -> Option<EngineError> {
    let snapshot_revision = document_snapshot
        .get("revision")
        .and_then(|revision| revision.get("counter"))
        .and_then(Value::as_u64);
    (request
        .document_revision
        .is_some_and(|revision| revision != document_revision)
        || snapshot_revision.is_some_and(|revision| revision != document_revision))
    .then(|| export_error("export document revision does not match the bound snapshot"))
}

impl InMemoryExportJob {
    pub fn with_async_driver(
        request: ExportJobRequest,
        plan: ExportPlan,
        document_snapshot: Value,
        document_revision: u64,
        provider_set: Option<ProviderSetLease>,
        driver: Arc<dyn AsyncExportJobDriver>,
    ) -> Self {
        let snapshot = Arc::new(document_snapshot);
        let provider_id = driver.provider_id().to_owned();
        let controller = match provider_identity_mismatch(
            &request,
            &snapshot,
            provider_set.as_ref(),
            &provider_id,
        ) {
            Some(error) => Err(error),
            None => ExportJobController::with_bound_plan(
                request.clone(),
                Arc::clone(&snapshot),
                document_revision,
                plan,
                provider_id,
            ),
        };
        let total_us = request.end_us.saturating_sub(request.start_us).max(0);
        let job = Self {
            request,
            document_snapshot: snapshot,
            document_revision,
            provider_set,
            driver: Some(driver),
            controller: Mutex::new(None),
            state: Arc::new(Mutex::new(JobState {
                status: ExportJobStatus::Queued,
                processed_us: 0,
                total_us,
                error: None,
                listeners: Vec::new(),
                listener_counter: 0,
                result: None,
                cancel_accepted: false,
                committed: false,
            })),
            started: AtomicBool::new(false),
            driver_cancel_requested: AtomicBool::new(false),
            terminal: Notify::new(),
        };
        match controller {
            Ok(controller) => *job.controller.lock() = Some(controller),
            Err(error) => {
                // Keep cleanup reachable through result/cancel even if validation fails.
                let mut controller = ExportJobController::failed(
                    job.request.clone(),
                    Arc::clone(&job.document_snapshot),
                    document_revision,
                    error,
                );
                controller.phase = ControllerPhase::Complete;
                *job.controller.lock() = Some(controller);
            }
        }
        job
    }

    pub(crate) fn failed(
        request: ExportJobRequest,
        document_snapshot: Value,
        document_revision: u64,
        error: EngineError,
    ) -> Self {
        let result = ExportResult {
            job_id: request.job_id.clone(),
            status: ExportResultStatus::Failed,
            output: None,
            error: Some(error.clone()),
        };
        let total_us = request.end_us.saturating_sub(request.start_us).max(0);
        Self {
            request,
            document_snapshot: Arc::new(document_snapshot),
            document_revision,
            provider_set: None,
            driver: None,
            controller: Mutex::new(None),
            state: Arc::new(Mutex::new(JobState {
                status: ExportJobStatus::Failed,
                processed_us: 0,
                total_us,
                error: Some(error),
                listeners: Vec::new(),
                listener_counter: 0,
                result: Some(result),
                cancel_accepted: false,
                committed: false,
            })),
            started: AtomicBool::new(true),
            driver_cancel_requested: AtomicBool::new(false),
            terminal: Notify::new(),
        }
    }

    pub fn document_snapshot(&self) -> &Value {
        &self.document_snapshot
    }
    pub fn document_revision(&self) -> u64 {
        self.document_revision
    }

    fn signal_driver_cancel(&self) {
        if !self.driver_cancel_requested.swap(true, Ordering::AcqRel) {
            if let Some(driver) = &self.driver {
                driver.request_cancel();
            }
        }
    }

    /// Accept cancellation only while no terminal result is decided. Returns
    /// false once a finalize commit (or the terminal result itself) closed it.
    fn accept_cancel(&self) -> bool {
        let mut state = self.state.lock();
        if state.result.is_some() || state.committed || state.cancel_accepted {
            return false;
        }
        state.cancel_accepted = true;
        true
    }

    fn cancel_accepted(&self) -> bool {
        self.state.lock().cancel_accepted
    }

    /// Close the cancellation window for an acknowledged finalize. Returns
    /// false when cancellation was accepted first, which forces a drain.
    fn commit_cancellation(&self) -> bool {
        let mut state = self.state.lock();
        if state.result.is_some() || state.cancel_accepted {
            return false;
        }
        state.committed = true;
        true
    }

    /// Once any terminal result is decided, later cancellation only waits.
    fn close_cancellation(&self) {
        let mut state = self.state.lock();
        if state.result.is_none() {
            state.committed = true;
        }
    }

    async fn run(&self) {
        let Some(mut controller) = self.controller.lock().take() else {
            return;
        };
        if !self.cancel_accepted() && controller.error.is_none() {
            if let Err(error) = self.activate_leases().await {
                controller.fail(error);
            }
        }
        loop {
            if self.cancel_accepted() {
                controller.cancel();
            }
            let action = controller.next_action();
            if let ExportJobAction::Complete { mut result } = action {
                // Cleanup stays awaited after the commit decision and before
                // terminal publication; cancels arriving now only wait.
                self.close_cancellation();
                if let Err(error) = self
                    .cleanup_provider_set(result.status != ExportResultStatus::Succeeded)
                    .await
                {
                    result.status = ExportResultStatus::Failed;
                    result.output = None;
                    result.error = Some(result.error.unwrap_or(error));
                }
                self.publish_terminal(&controller, result);
                return;
            }
            self.publish_progress(&controller);
            let finalize_commit = matches!(&action, ExportJobAction::Finalize { .. });
            let (action_id, result) = self.drive_action(action).await;
            // A zero-byte finalize is a failure, not a commit, so it must not
            // close the cancellation window.
            let committed_finalize =
                finalize_commit && matches!(&result, Ok(step) if step.bytes_written > 0);
            if self.cancel_accepted() {
                // Cancellation won before the finalize acknowledgement: the
                // controller must drive Drain before cleanup and terminal.
                controller.cancel();
            } else if committed_finalize && !self.commit_cancellation() {
                controller.cancel();
            }
            if let Err(error) = controller.acknowledge(action_id, result) {
                controller.fail(error);
            }
            if controller.result.is_some() {
                self.close_cancellation();
            }
            if controller.result.is_none() {
                self.publish_progress(&controller);
            }
        }
    }

    async fn drive_action(
        &self,
        action: ExportJobAction,
    ) -> (u64, Result<ExportStepResult, EngineError>) {
        let Some(driver) = &self.driver else {
            return (
                action.action_id().unwrap_or(0),
                Err(export_error("no export driver attached")),
            );
        };
        match action {
            ExportJobAction::Initialize { action_id, .. } => {
                (action_id, driver.initialize(&self.document_snapshot).await)
            }
            ExportJobAction::Frame {
                action_id,
                index,
                ticks,
                pts_us,
                duration_us,
            } => (
                action_id,
                driver
                    .drive(
                        ExportStep::Frame {
                            index,
                            ticks,
                            pts_us,
                            duration_us,
                        },
                        &self.document_snapshot,
                    )
                    .await,
            ),
            ExportJobAction::AudioWindow {
                action_id,
                index,
                start_sample,
                sample_count,
                sample_rate,
                start_us,
                end_us,
                pts_us,
            } => (
                action_id,
                driver
                    .drive(
                        ExportStep::AudioWindow {
                            index,
                            start_sample,
                            sample_count,
                            sample_rate,
                            start_us,
                            end_us,
                            pts_us,
                        },
                        &self.document_snapshot,
                    )
                    .await,
            ),
            ExportJobAction::Finalize { action_id } => {
                (action_id, driver.finalize(&self.document_snapshot).await)
            }
            ExportJobAction::Drain { action_id } => {
                self.signal_driver_cancel();
                (
                    action_id,
                    driver.drain().await.map(|()| ExportStepResult::bytes(0)),
                )
            }
            ExportJobAction::Complete { .. } => (
                0,
                Err(export_error("terminal export action cannot be driven")),
            ),
        }
    }

    async fn activate_leases(&self) -> Result<(), EngineError> {
        if let Some(provider_set) = &self.provider_set {
            for lease in provider_set.leases().values() {
                lease.activate().await?;
            }
        }
        Ok(())
    }

    async fn cleanup_provider_set(&self, drain: bool) -> Result<(), EngineError> {
        let Some(provider_set) = &self.provider_set else {
            return Ok(());
        };
        let mut failure = None;
        for lease in provider_set.leases().values() {
            if drain {
                if let Err(error) = lease.drain().await {
                    failure.get_or_insert(error);
                }
            }
            if let Err(error) = lease.deactivate().await {
                failure.get_or_insert(error);
            }
        }
        if let Err(error) = provider_set.dispose().await {
            failure.get_or_insert(error);
        }
        failure.map_or(Ok(()), Err)
    }

    fn publish_progress(&self, controller: &ExportJobController) {
        let (listeners, update) = {
            let mut state = self.state.lock();
            if state.result.is_some() {
                return;
            }
            state.status = if controller.initialized {
                ExportJobStatus::Running
            } else {
                ExportJobStatus::Queued
            };
            state.processed_us = controller.processed_us;
            state.error = controller.error.clone();
            let update = progress_update(&self.request.job_id, &state);
            let listeners = state
                .listeners
                .iter()
                .map(|(_, listener)| Arc::clone(listener))
                .collect::<Vec<_>>();
            (listeners, update)
        };
        notify_listeners(listeners, update);
    }

    fn publish_terminal(&self, controller: &ExportJobController, result: ExportResult) {
        let (listeners, update) = {
            let mut state = self.state.lock();
            if state.result.is_some() {
                return;
            }
            state.status = job_status(result.status);
            state.processed_us = controller.processed_us;
            state.error = result.error.clone();
            state.result = Some(result);
            let update = progress_update(&self.request.job_id, &state);
            let listeners = state
                .listeners
                .iter()
                .map(|(_, listener)| Arc::clone(listener))
                .collect::<Vec<_>>();
            (listeners, update)
        };
        self.terminal.notify_waiters();
        notify_listeners(listeners, update);
    }

    async fn wait_for_terminal(&self) {
        loop {
            let notified = self.terminal.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.state.lock().result.is_some() {
                return;
            }
            notified.await;
        }
    }
}

impl ExportJob for InMemoryExportJob {
    fn job_id(&self) -> &str {
        &self.request.job_id
    }
    fn status(&self) -> ExportJobStatus {
        self.state.lock().status
    }
    fn progress(
        &self,
        listener: Arc<dyn Fn(ExportProgressUpdate) + Send + Sync>,
    ) -> SubscriptionHandle {
        let (id, latest) = {
            let mut state = self.state.lock();
            state.listener_counter += 1;
            let id = state.listener_counter;
            let latest = progress_update(&self.request.job_id, &state);
            state.listeners.push((id, Arc::clone(&listener)));
            (id, latest)
        };
        listener(latest);
        let state = Arc::clone(&self.state);
        SubscriptionHandle::new(move || {
            state
                .lock()
                .listeners
                .retain(|(existing, _)| *existing != id)
        })
    }
    fn cancel<'a>(&'a self) -> BoxedFuture<'a, ()> {
        if self.accept_cancel() {
            self.signal_driver_cancel();
        }
        Box::pin(async move {
            if self
                .started
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                self.run().await;
            } else {
                self.wait_for_terminal().await;
            }
            Ok(())
        })
    }
    fn result<'a>(&'a self) -> BoxedFuture<'a, ExportResult> {
        Box::pin(async move {
            if self
                .started
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                self.run().await;
            } else {
                self.wait_for_terminal().await;
            }
            self.state
                .lock()
                .result
                .clone()
                .ok_or_else(|| export_error("export terminated without a result"))
        })
    }
}

fn progress_update(job_id: &str, state: &JobState) -> ExportProgressUpdate {
    ExportProgressUpdate {
        job_id: job_id.to_owned(),
        status: state.status,
        completed_us: state.processed_us,
        total_us: state.total_us,
        error: state.error.clone(),
    }
}
fn notify_listeners(
    listeners: Vec<Arc<dyn Fn(ExportProgressUpdate) + Send + Sync>>,
    update: ExportProgressUpdate,
) {
    for listener in listeners {
        listener(update.clone());
    }
}
fn job_status(status: ExportResultStatus) -> ExportJobStatus {
    match status {
        ExportResultStatus::Succeeded => ExportJobStatus::Succeeded,
        ExportResultStatus::Cancelled => ExportJobStatus::Cancelled,
        ExportResultStatus::Failed => ExportJobStatus::Failed,
    }
}
fn export_error(message: impl Into<String>) -> EngineError {
    EngineError::new(EngineErrorCode::ExportFailed, message)
}
fn serialize_snapshot<S: Serializer>(
    snapshot: &Arc<Value>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    snapshot.as_ref().serialize(serializer)
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExportJobAction {
    Initialize {
        action_id: u64,
        request: ExportJobRequest,
        #[serde(serialize_with = "serialize_snapshot")]
        document_snapshot: Arc<Value>,
        plan: ExportPlan,
        provider_id: String,
    },
    Frame {
        action_id: u64,
        index: i64,
        ticks: i64,
        pts_us: i64,
        duration_us: i64,
    },
    AudioWindow {
        action_id: u64,
        index: usize,
        start_sample: u64,
        sample_count: u64,
        sample_rate: u32,
        start_us: i64,
        end_us: i64,
        pts_us: i64,
    },
    Finalize {
        action_id: u64,
    },
    Drain {
        action_id: u64,
    },
    Complete {
        result: ExportResult,
    },
}

impl ExportJobAction {
    fn action_id(&self) -> Option<u64> {
        match self {
            Self::Initialize { action_id, .. }
            | Self::Frame { action_id, .. }
            | Self::AudioWindow { action_id, .. }
            | Self::Finalize { action_id }
            | Self::Drain { action_id } => Some(*action_id),
            Self::Complete { .. } => None,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExportActionAck {
    action_id: u64,
    #[serde(default)]
    bytes_written: u64,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ControllerPhase {
    Initialize,
    Frames,
    Audio,
    Finalize,
    Drain,
    Complete,
}

/// One next-action/ack state machine shared by WebCodecs and native adapters.
pub struct ExportJobController {
    request: ExportJobRequest,
    document_snapshot: Arc<Value>,
    document_revision: u64,
    plan: Option<ExportPlan>,
    sample_rate: Option<u32>,
    provider_id: String,
    audio_windows: Vec<rimecut_timeline::ExportAudioWindow>,
    phase: ControllerPhase,
    frame_index: i64,
    audio_index: usize,
    action_counter: u64,
    pending: Option<ExportJobAction>,
    cancel_requested: bool,
    initialized: bool,
    processed_us: i64,
    bytes_written: u64,
    error: Option<EngineError>,
    result: Option<ExportResult>,
}

impl ExportJobController {
    pub fn new(request: ExportJobRequest, document_snapshot: Value) -> Result<Self, EngineError> {
        let document = crate::project_document::ProjectDocument::deserialize(&document_snapshot)
            .map_err(|error| export_error(format!("invalid export document snapshot: {error}")))?;
        let plan_request = export_plan_request(&request, &document)?;
        let plan = rimecut_timeline::build_export_plan(&plan_request)
            .map_err(|error| export_error(error.to_string()))?;
        let provider_id = document_snapshot
            .get("providers")
            .and_then(|providers| providers.get("runtime.media.codec/v1"))
            .and_then(|selection| selection.get("providerId"))
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    "export codec provider is not selected",
                )
            })?;
        Self::from_parts(
            request,
            Arc::new(document_snapshot),
            document.revision.counter,
            plan,
            plan_request.sample_rate,
            provider_id,
        )
    }

    fn with_bound_plan(
        request: ExportJobRequest,
        document_snapshot: Arc<Value>,
        document_revision: u64,
        plan: ExportPlan,
        provider_id: String,
    ) -> Result<Self, EngineError> {
        let document =
            crate::project_document::ProjectDocument::deserialize(document_snapshot.as_ref())
                .map_err(|error| {
                    export_error(format!("invalid export document snapshot: {error}"))
                })?;
        let plan_request = export_plan_request(&request, &document)?;
        Self::from_parts(
            request,
            document_snapshot,
            document_revision,
            plan,
            plan_request.sample_rate,
            provider_id,
        )
    }

    fn from_parts(
        request: ExportJobRequest,
        document_snapshot: Arc<Value>,
        document_revision: u64,
        plan: ExportPlan,
        sample_rate: Option<u32>,
        provider_id: String,
    ) -> Result<Self, EngineError> {
        if let Some(error) = bound_revision_error(&request, &document_snapshot, document_revision) {
            return Err(error);
        }
        if provider_id.is_empty() {
            return Err(EngineError::new(
                EngineErrorCode::ProviderUnavailable,
                "export driver did not declare its provider identity",
            ));
        }
        let audio_windows = export_audio_windows(&plan);
        Ok(Self {
            request,
            document_snapshot,
            document_revision,
            plan: Some(plan),
            sample_rate,
            provider_id,
            audio_windows,
            phase: ControllerPhase::Initialize,
            frame_index: 0,
            audio_index: 0,
            action_counter: 0,
            pending: None,
            cancel_requested: false,
            initialized: false,
            processed_us: 0,
            bytes_written: 0,
            error: None,
            result: None,
        })
    }

    fn failed(
        request: ExportJobRequest,
        document_snapshot: Arc<Value>,
        document_revision: u64,
        error: EngineError,
    ) -> Self {
        Self {
            request,
            document_snapshot,
            document_revision,
            plan: None,
            sample_rate: None,
            provider_id: String::new(),
            audio_windows: Vec::new(),
            phase: ControllerPhase::Complete,
            frame_index: 0,
            audio_index: 0,
            action_counter: 0,
            pending: None,
            cancel_requested: false,
            initialized: false,
            processed_us: 0,
            bytes_written: 0,
            error: Some(error),
            result: None,
        }
    }

    fn fail(&mut self, error: EngineError) {
        if self.result.is_none() {
            if self.error.is_none() {
                self.error = Some(error);
            }
            self.phase = if self.initialized {
                ControllerPhase::Drain
            } else {
                ControllerPhase::Complete
            };
        }
    }
    fn cancel(&mut self) {
        if self.result.is_none() {
            self.cancel_requested = true;
        }
    }

    pub fn next_action(&mut self) -> ExportJobAction {
        if let Some(action) = &self.pending {
            return action.clone();
        }
        if let Some(result) = &self.result {
            return ExportJobAction::Complete {
                result: result.clone(),
            };
        }
        if self.cancel_requested || self.error.is_some() {
            self.phase = if self.initialized {
                ControllerPhase::Drain
            } else {
                ControllerPhase::Complete
            };
        }
        let action_id = self.action_counter.saturating_add(1);
        let action = match self.phase {
            ControllerPhase::Initialize => {
                let Some(plan) = self.plan.clone() else {
                    self.phase = ControllerPhase::Complete;
                    return self.next_action();
                };
                self.initialized = true;
                ExportJobAction::Initialize {
                    action_id,
                    request: self.request.clone(),
                    document_snapshot: Arc::clone(&self.document_snapshot),
                    plan,
                    provider_id: self.provider_id.clone(),
                }
            }
            ControllerPhase::Frames => {
                let Some(plan) = self.plan.clone() else {
                    self.phase = ControllerPhase::Complete;
                    return self.next_action();
                };
                if self.frame_index >= plan.frame_count {
                    self.phase = ControllerPhase::Audio;
                    return self.next_action();
                }
                let index = self.frame_index;
                let (local_ticks, pts_us) = match export_frame_time(&plan, index) {
                    Ok(frame) => frame,
                    Err(error) => {
                        self.fail(export_error(error.to_string()));
                        return self.next_action();
                    }
                };
                // Interleave audio windows chronologically with video frames so
                // streaming MP4 muxers (Media Foundation SinkWriter, AVAssetWriter,
                // Mediabunny) never hit stream-skew backpressure or surface
                // retention deadlocks waiting for audio at t=0.
                if let Some(window) = self
                    .audio_windows
                    .get(self.audio_index)
                    .copied()
                    .filter(|window| window.start_micros <= pts_us)
                {
                    match self.build_audio_action(action_id, self.audio_index, window) {
                        Ok(action) => action,
                        Err(error) => {
                            self.fail(error);
                            return self.next_action();
                        }
                    }
                } else {
                    match self.build_frame_action(action_id, &plan, index, local_ticks, pts_us) {
                        Ok(action) => action,
                        Err(error) => {
                            self.fail(error);
                            return self.next_action();
                        }
                    }
                }
            }
            ControllerPhase::Audio if self.audio_index < self.audio_windows.len() => {
                let index = self.audio_index;
                let window = self.audio_windows[index];
                match self.build_audio_action(action_id, index, window) {
                    Ok(action) => action,
                    Err(error) => {
                        self.fail(error);
                        return self.next_action();
                    }
                }
            }
            ControllerPhase::Audio => {
                self.phase = ControllerPhase::Finalize;
                return self.next_action();
            }
            ControllerPhase::Finalize => ExportJobAction::Finalize { action_id },
            ControllerPhase::Drain => ExportJobAction::Drain { action_id },
            ControllerPhase::Complete => {
                let result = self.failure_result(false);
                self.result = Some(result.clone());
                return ExportJobAction::Complete { result };
            }
        };
        self.action_counter = action_id;
        self.pending = Some(action.clone());
        action
    }

    fn acknowledge(
        &mut self,
        action_id: u64,
        result: Result<ExportStepResult, EngineError>,
    ) -> Result<(), EngineError> {
        let action = self
            .pending
            .take()
            .ok_or_else(|| export_error("export acknowledgement has no outstanding action"))?;
        if action.action_id() != Some(action_id) {
            self.pending = Some(action);
            return Err(export_error(
                "export acknowledgement does not match the outstanding action",
            ));
        }
        let result = match result {
            Ok(result) => result,
            Err(error) => {
                if matches!(action, ExportJobAction::Drain { .. }) {
                    self.error = Some(error);
                    self.result = Some(self.failure_result(true));
                } else {
                    self.fail(error);
                }
                return Ok(());
            }
        };
        match action {
            ExportJobAction::Initialize { .. } => self.phase = ControllerPhase::Frames,
            ExportJobAction::Frame {
                pts_us,
                duration_us,
                ..
            } => {
                self.frame_index += 1;
                self.processed_us = self
                    .processed_us
                    .max(pts_us.saturating_add(duration_us))
                    .min(self.total_us());
            }
            ExportJobAction::AudioWindow {
                pts_us,
                start_us,
                end_us,
                ..
            } => {
                self.audio_index += 1;
                let frames_complete = self
                    .plan
                    .as_ref()
                    .is_none_or(|plan| self.frame_index >= plan.frame_count);
                let audio_progress_us = if frames_complete {
                    pts_us.saturating_add(end_us.saturating_sub(start_us))
                } else {
                    pts_us
                };
                self.processed_us = self
                    .processed_us
                    .max(audio_progress_us)
                    .min(self.total_us());
            }
            ExportJobAction::Finalize { .. } => {
                if self.cancel_requested {
                    self.phase = ControllerPhase::Drain;
                } else if result.bytes_written == 0 {
                    self.fail(export_error(
                        "export sink contains no finalized media bytes",
                    ));
                } else {
                    self.bytes_written = result.bytes_written;
                    self.processed_us = self.total_us();
                    self.result = Some(ExportResult {
                        job_id: self.request.job_id.clone(),
                        status: ExportResultStatus::Succeeded,
                        output: Some(ExportOutput {
                            destination: self.request.destination.clone(),
                            mime_type: self
                                .request
                                .destination
                                .mime_type
                                .clone()
                                .unwrap_or_else(|| "video/mp4".to_owned()),
                            byte_length: self.bytes_written,
                            provider_id: self.provider_id.clone(),
                        }),
                        error: None,
                    });
                }
            }
            ExportJobAction::Drain { .. } => self.result = Some(self.failure_result(false)),
            ExportJobAction::Complete { .. } => {
                return Err(export_error(
                    "terminal export action cannot be acknowledged",
                ));
            }
        }
        Ok(())
    }

    fn build_frame_action(
        &self,
        action_id: u64,
        plan: &ExportPlan,
        index: i64,
        local_ticks: i64,
        pts_us: i64,
    ) -> Result<ExportJobAction, EngineError> {
        let base_ticks = (i128::from(self.request.start_us) * i128::from(time::TICKS_PER_SECOND)
            + 500_000)
            / 1_000_000;
        let ticks = i64::try_from(base_ticks)
            .ok()
            .and_then(|base| base.checked_add(local_ticks))
            .ok_or_else(|| export_error("export timeline timestamp overflow"))?;
        let duration_us = ticks_to_micros(plan.ticks_per_frame)
            .min(self.total_us().saturating_sub(pts_us))
            .max(1);
        Ok(ExportJobAction::Frame {
            action_id,
            index,
            ticks,
            pts_us,
            duration_us,
        })
    }

    fn build_audio_action(
        &self,
        action_id: u64,
        index: usize,
        window: rimecut_timeline::ExportAudioWindow,
    ) -> Result<ExportJobAction, EngineError> {
        let rate = self
            .sample_rate
            .ok_or_else(|| export_error("audio export plan has no sample rate"))?;
        let start_us = self.request.start_us.saturating_add(window.start_micros);
        let end_us = self.request.start_us.saturating_add(window.end_micros);
        let start_sample =
            u64::try_from((i128::from(start_us) * i128::from(rate) + 500_000) / 1_000_000)
                .map_err(|_| export_error("audio export sample timestamp overflow"))?;
        Ok(ExportJobAction::AudioWindow {
            action_id,
            index,
            start_sample,
            sample_count: window.sample_count,
            sample_rate: rate,
            start_us,
            end_us,
            pts_us: window.start_micros,
        })
    }

    fn failure_result(&self, drain_failed: bool) -> ExportResult {
        let cancelled = self.cancel_requested && !drain_failed;
        ExportResult {
            job_id: self.request.job_id.clone(),
            status: if cancelled {
                ExportResultStatus::Cancelled
            } else {
                ExportResultStatus::Failed
            },
            output: None,
            error: if cancelled {
                None
            } else {
                Some(
                    self.error
                        .clone()
                        .unwrap_or_else(|| export_error("export failed")),
                )
            },
        }
    }
    fn total_us(&self) -> i64 {
        self.request
            .end_us
            .saturating_sub(self.request.start_us)
            .max(0)
    }

    pub fn acknowledge_json(&mut self, acknowledgement_json: &str) -> Result<String, EngineError> {
        let ack: ExportActionAck = serde_json::from_str(acknowledgement_json).map_err(|error| {
            EngineError::new(
                EngineErrorCode::HostMessageInvalid,
                format!("invalid export action acknowledgement: {error}"),
            )
        })?;
        let result = ack.error.map_or_else(
            || Ok(ExportStepResult::bytes(ack.bytes_written)),
            |message| Err(export_error(message)),
        );
        self.acknowledge(ack.action_id, result)?;
        self.snapshot_json()
    }
    pub fn request_cancel(&mut self) -> Result<String, EngineError> {
        self.cancel();
        self.snapshot_json()
    }
    pub fn snapshot_json(&self) -> Result<String, EngineError> {
        let status = self
            .result
            .as_ref()
            .map(|result| job_status(result.status))
            .unwrap_or(if self.initialized {
                ExportJobStatus::Running
            } else {
                ExportJobStatus::Queued
            });
        serde_json::to_string(&serde_json::json!({
            "jobId": self.request.job_id, "status": status,
            "completedMicroseconds": self.processed_us, "totalMicroseconds": self.total_us(),
            "error": self.error, "result": self.result,
            "documentRevision": self.document_revision, "bytesWritten": self.bytes_written,
        }))
        .map_err(|error| export_error(error.to_string()))
    }
}
