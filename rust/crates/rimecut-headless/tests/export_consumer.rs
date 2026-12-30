//! Export protocol/lifecycle regressions. Actual media-output acceptance lives in
//! egui_consumer.rs and uses Session render/export with a real GPU/GIF provider.

use parking_lot::Mutex;
use rimecut_headless::{
    AsyncExportJobDriver, BoxedFuture, EngineError, EngineErrorCode, ExportJob,
    ExportJobController, ExportJobRequest, ExportJobStatus, ExportResultStatus, ExportStep,
    ExportStepResult, HeadlessEngine, InMemoryExportJob, InMemoryHeadlessEngine,
    MediaSourceDescriptor, MediaSourceKind, ProviderDefinitionDescriptor, ProviderLease,
    ProviderSetLease, SessionOpenOptions,
};
use rimecut_timeline::{ExportFrameRate, ExportPlan, ExportPlanRequest, build_export_plan};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::Semaphore;

fn document_value() -> Value {
    json!({
        "projectId": "prj-export", "schemaVersion": 2,
        "revision": { "counter": 4, "hash": "0".repeat(64) },
        "metadata": {
            "title": "export", "createdAtMs": 0, "updatedAtMs": 0,
            "host": { "platform": "test", "appVersion": "0" }
        },
        "providers": { "runtime.media.codec/v1": { "providerId": "test.codec", "capabilityVersion": "v1" } },
        "timeline": {
            "durationMicroseconds": 2_000_000, "frameRateNumerator": 10,
            "frameRateDenominator": 1, "sampleRate": 48_000, "channels": 2
        },
        "scenes": [{
            "sceneId": "scene-1", "ownerFeatureId": "rimecut.timeline",
            "payloadSchemaVersion": 1, "payloadHash": "0".repeat(64),
            "payload": {
                "id": "scene-1", "name": "Main", "isMain": true, "order": 0,
                "tracks": { "overlay": [], "main": { "id": "track-1", "type": "video", "elements": [] }, "audio": [] },
                "bookmarks": [], "createdAt": "2026-10-13T00:00:00Z", "updatedAt": "2026-10-13T00:00:00Z"
            }
        }],
        "currentSceneId": "scene-1"
    })
}

fn document() -> rimecut_headless::ProjectDocument {
    serde_json::from_value(document_value()).expect("document")
}

fn request() -> ExportJobRequest {
    ExportJobRequest {
        session_id: "session".into(),
        job_id: "job".into(),
        scene_id: "scene-1".into(),
        destination: MediaSourceDescriptor {
            media_id: "out".into(),
            kind: MediaSourceKind::NativePath,
            locator: "out.mp4".into(),
            mime_type: None,
            telemetry: None,
        },
        start_us: 1_000_000,
        end_us: 1_200_000,
        document_revision: Some(4),
        provider_set_id: None,
        encoder_config: Some(
            json!({ "includeAudio": true, "audioWindowSizeMs": 100, "includeTailFrame": false }),
        ),
    }
}

fn controller() -> ExportJobController {
    ExportJobController::new(
        request(),
        serde_json::to_value(document()).expect("snapshot"),
    )
    .expect("controller")
}
fn action(controller: &mut ExportJobController) -> Value {
    serde_json::to_value(controller.next_action()).expect("action JSON")
}
fn ack(controller: &mut ExportJobController, action: &Value, bytes: u64) -> Value {
    serde_json::from_str(
        &controller
            .acknowledge_json(
                &json!({
                    "actionId": action["actionId"], "bytesWritten": bytes,
                })
                .to_string(),
            )
            .expect("acknowledge action"),
    )
    .expect("snapshot JSON")
}

#[test]
fn ranged_export_uses_relative_pts_absolute_source_addresses_and_monotonic_progress() {
    let mut controller = controller();
    let initialize = action(&mut controller);
    assert_eq!(initialize["kind"], "initialize");
    assert_eq!(initialize["documentSnapshot"]["revision"]["counter"], 4);
    ack(&mut controller, &initialize, 0);

    // Audio window 0 (0..100ms) is emitted chronologically before frame 0 (pts 0)
    // without advancing completedMicroseconds past unrendered video.
    let audio0 = action(&mut controller);
    assert_eq!(audio0["kind"], "audioWindow");
    assert_eq!(audio0["startSample"], 48_000);
    assert_eq!(audio0["sampleCount"], 4_800);
    assert_eq!(audio0["sampleRate"], 48_000);
    assert_eq!(audio0["startUs"], 1_000_000);
    assert_eq!(audio0["ptsUs"], 0);
    let after_audio0 = ack(&mut controller, &audio0, 256);
    assert_eq!(after_audio0["completedMicroseconds"], 0);

    let first = action(&mut controller);
    assert_eq!(first["kind"], "frame");
    assert_eq!(first["ticks"], 120_000);
    assert_eq!(first["ptsUs"], 0);
    assert_eq!(first["durationUs"], 100_000);
    let after_first = ack(&mut controller, &first, 4096);
    assert_eq!(after_first["completedMicroseconds"], 100_000);

    // Audio window 1 (100..200ms) is emitted chronologically before frame 1 (pts 100ms).
    let audio1 = action(&mut controller);
    assert_eq!(audio1["kind"], "audioWindow");
    assert_eq!(audio1["startSample"], 52_800);
    assert_eq!(audio1["sampleCount"], 4_800);
    assert_eq!(audio1["ptsUs"], 100_000);
    let after_audio1 = ack(&mut controller, &audio1, 256);
    assert_eq!(after_audio1["completedMicroseconds"], 100_000);

    let second = action(&mut controller);
    assert_eq!(second["kind"], "frame");
    assert_eq!(second["ticks"], 132_000);
    assert_eq!(second["ptsUs"], 100_000);
    let after_video = ack(&mut controller, &second, 4096);
    assert_eq!(after_video["completedMicroseconds"], 200_000);

    let finalize = action(&mut controller);
    assert_eq!(finalize["kind"], "finalize");
    let terminal = ack(&mut controller, &finalize, 1234);
    assert_eq!(terminal["status"], "succeeded");
    assert_eq!(terminal["result"]["output"]["byteLength"], 1234);
    assert_eq!(terminal["totalMicroseconds"], 200_000);
    controller
        .request_cancel()
        .expect("terminal cancel is harmless");
    assert_eq!(action(&mut controller)["result"]["status"], "succeeded");
}

#[test]
fn multi_second_export_interleaves_audio_windows_with_video_frames() {
    let mut doc = document_value();
    doc["timeline"]["durationMicroseconds"] = json!(5_000_000);
    doc["timeline"]["frameRateNumerator"] = json!(25);
    doc["timeline"]["frameRateDenominator"] = json!(1);
    let mut req = request();
    req.start_us = 0;
    req.end_us = 5_000_000;
    req.encoder_config = Some(json!({
        "includeAudio": true,
        "audioWindowSizeMs": 250,
        "includeTailFrame": false
    }));
    let mut controller = ExportJobController::new(req, doc).expect("controller");
    let init = action(&mut controller);
    assert_eq!(init["kind"], "initialize");
    ack(&mut controller, &init, 0);

    let mut frame_count = 0usize;
    let mut audio_count = 0usize;
    let mut max_audio_end_us = 0i64;
    let mut prev_progress = 0i64;
    loop {
        let next = action(&mut controller);
        match next["kind"].as_str().unwrap_or_default() {
            "audioWindow" => {
                audio_count += 1;
                let start_us = next["startUs"].as_i64().unwrap();
                let end_us = next["endUs"].as_i64().unwrap();
                assert!(end_us >= start_us);
                max_audio_end_us = max_audio_end_us.max(end_us);
                let snap = ack(&mut controller, &next, 0);
                let progress = snap["completedMicroseconds"].as_i64().unwrap();
                assert!(progress >= prev_progress);
                prev_progress = progress;
            }
            "frame" => {
                frame_count += 1;
                let pts_us = next["ptsUs"].as_i64().unwrap();
                // Audio has always been scheduled through at least this frame's PTS so
                // streaming MP4 muxers never starve the audio stream while encoding video.
                assert!(
                    max_audio_end_us >= pts_us,
                    "frame pts {pts_us} outran scheduled audio end {max_audio_end_us}"
                );
                let snap = ack(&mut controller, &next, 0);
                let progress = snap["completedMicroseconds"].as_i64().unwrap();
                assert!(progress >= prev_progress);
                prev_progress = progress;
            }
            "finalize" => {
                let snap = ack(&mut controller, &next, 4096);
                assert_eq!(snap["status"], "succeeded");
                break;
            }
            other => panic!("unexpected export action: {other}"),
        }
    }
    assert_eq!(frame_count, 125);
    assert_eq!(audio_count, 20);
    assert_eq!(prev_progress, 5_000_000);
}

#[test]
fn out_of_order_ack_keeps_pending_work_and_in_flight_cancel_drains_once() {
    let mut controller = controller();
    let initialize = action(&mut controller);
    ack(&mut controller, &initialize, 0);
    let frame = action(&mut controller);
    assert!(controller.acknowledge_json(r#"{"actionId":999}"#).is_err());
    assert_eq!(action(&mut controller), frame);
    controller.request_cancel().expect("cancel");
    ack(&mut controller, &frame, 1);
    let drain = action(&mut controller);
    assert_eq!(drain["kind"], "drain");
    ack(&mut controller, &drain, 0);
    let terminal = action(&mut controller);
    assert_eq!(terminal["result"]["status"], "cancelled");
    assert!(terminal["result"].get("output").is_none());
    assert!(
        controller
            .acknowledge_json(&json!({ "actionId": drain["actionId"] }).to_string())
            .is_err()
    );
    assert_eq!(action(&mut controller), terminal);
}

#[test]
fn cancellation_during_finalize_cannot_publish_a_committed_success() {
    let mut controller = controller();
    loop {
        let next = action(&mut controller);
        if next["kind"] == "finalize" {
            controller
                .request_cancel()
                .expect("cancel during finalization");
            ack(&mut controller, &next, 1234);
            break;
        }
        ack(&mut controller, &next, 0);
    }
    let drain = action(&mut controller);
    assert_eq!(drain["kind"], "drain");
    ack(&mut controller, &drain, 0);
    assert_eq!(action(&mut controller)["result"]["status"], "cancelled");
}

struct Driver {
    provider_id: &'static str,
    entered: Semaphore,
    release: Semaphore,
    gate: bool,
    gate_finalize: AtomicBool,
    drain_error: bool,
    events: Arc<Mutex<Vec<&'static str>>>,
}
impl AsyncExportJobDriver for Driver {
    fn provider_id(&self) -> &str {
        self.provider_id
    }
    fn initialize<'a>(&'a self, _: &'a Value) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            self.events.lock().push("initialize");
            Ok(ExportStepResult::bytes(0))
        })
    }
    fn drive<'a>(&'a self, _: ExportStep, _: &'a Value) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            if self.gate {
                self.entered.add_permits(1);
                self.release
                    .acquire()
                    .await
                    .map_err(|_| EngineError::new(EngineErrorCode::ExportFailed, "gate closed"))?
                    .forget();
            }
            Ok(ExportStepResult::bytes(4096))
        })
    }
    fn finalize<'a>(&'a self, _: &'a Value) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            self.events.lock().push("finalize");
            if self.gate_finalize.load(Ordering::Acquire) {
                self.entered.add_permits(1);
                self.release
                    .acquire()
                    .await
                    .map_err(|_| {
                        EngineError::new(EngineErrorCode::ExportFailed, "finalize gate closed")
                    })?
                    .forget();
            }
            Ok(ExportStepResult::bytes(128))
        })
    }
    fn request_cancel(&self) {
        self.events.lock().push("cancel");
    }
    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("drain");
            if self.drain_error {
                Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    "partial output removal failed",
                ))
            } else {
                Ok(())
            }
        })
    }
}

struct Lease {
    descriptor: ProviderDefinitionDescriptor,
    events: Arc<Mutex<Vec<&'static str>>>,
    deactivate_entered: Option<Arc<Semaphore>>,
    deactivate_release: Option<Arc<Semaphore>>,
}
impl ProviderLease for Lease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }
    fn activate<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("lease-activate");
            Ok(())
        })
    }
    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("lease-drain");
            Ok(())
        })
    }
    fn deactivate<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("lease-deactivate");
            if let (Some(entered), Some(release)) =
                (&self.deactivate_entered, &self.deactivate_release)
            {
                entered.add_permits(1);
                release
                    .acquire()
                    .await
                    .map_err(|_| {
                        EngineError::new(EngineErrorCode::ExportFailed, "deactivate gate closed")
                    })?
                    .forget();
            }
            Ok(())
        })
    }
    fn dispose<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("lease-dispose");
            Ok(())
        })
    }
}

fn export_plan() -> ExportPlan {
    build_export_plan(&ExportPlanRequest {
        payload_version: 1,
        duration_ticks: 24_000,
        fps: ExportFrameRate {
            numerator: 10,
            denominator: 1,
        },
        sample_rate: Some(48_000),
        audio_window_size_ms: Some(100),
        include_tail_frame: false,
    })
    .expect("plan")
}

fn build_job(
    selected_provider: Option<&str>,
    leased_provider: Option<&str>,
    driver_provider: &'static str,
    gate: bool,
    drain_error: bool,
    stale: bool,
    deactivate_gate: Option<(Arc<Semaphore>, Arc<Semaphore>)>,
) -> (Arc<InMemoryExportJob>, Arc<Driver>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(Driver {
        provider_id: driver_provider,
        entered: Semaphore::new(0),
        release: Semaphore::new(0),
        gate,
        drain_error,
        gate_finalize: AtomicBool::new(false),
        events: Arc::clone(&events),
    });
    let lease = leased_provider.map(|provider_id| {
        let (deactivate_entered, deactivate_release) = match &deactivate_gate {
            Some((entered, release)) => (Some(Arc::clone(entered)), Some(Arc::clone(release))),
            None => (None, None),
        };
        let lease: Arc<dyn ProviderLease> = Arc::new(Lease {
            descriptor: ProviderDefinitionDescriptor {
                provider_id: provider_id.into(),
                capability: "runtime.media.codec/v1".into(),
                capability_version: "v1".into(),
                priority: "fallback".into(),
                platforms: vec!["test".into()],
                compatibility: None,
            },
            events: Arc::clone(&events),
            deactivate_entered,
            deactivate_release,
        });
        lease
    });
    let provider_set = lease.map(|lease| {
        ProviderSetLease::from_leases(HashMap::from([("runtime.media.codec/v1".into(), lease)]))
    });
    let mut snapshot = document_value();
    snapshot["providers"] = match selected_provider {
        Some(provider_id) => json!({
            "runtime.media.codec/v1": { "providerId": provider_id, "capabilityVersion": "v1" }
        }),
        None => json!({}),
    };
    let mut request = request();
    if stale {
        request.document_revision = Some(3);
    }
    let job = InMemoryExportJob::with_async_driver(
        request,
        export_plan(),
        snapshot,
        4,
        provider_set,
        driver.clone(),
    );
    (Arc::new(job), driver)
}

fn job(gate: bool, drain_error: bool, stale: bool) -> (Arc<InMemoryExportJob>, Arc<Driver>) {
    build_job(
        Some("test.codec"),
        Some("test.codec"),
        "test.codec",
        gate,
        drain_error,
        stale,
        None,
    )
}

#[tokio::test]
async fn async_sink_size_is_authoritative_and_terminal_cancel_cannot_reenter_driver() {
    let (job, driver) = job(false, false, false);
    let result = job.result().await.expect("result");
    assert_eq!(result.status, ExportResultStatus::Succeeded);
    assert_eq!(result.output.expect("output").byte_length, 128);
    assert_eq!(
        &*driver.events.lock(),
        &[
            "lease-activate",
            "initialize",
            "finalize",
            "lease-deactivate",
            "lease-dispose"
        ]
    );
    job.cancel().await.expect("terminal cancel");
    assert!(!driver.events.lock().contains(&"cancel"));
}

#[tokio::test]
async fn stale_snapshot_never_initializes_driver_but_releases_its_owned_provider() {
    let (job, driver) = job(false, false, true);
    let result = job.result().await.expect("result");
    assert_eq!(result.status, ExportResultStatus::Failed);
    assert!(result.error.expect("error").message.contains("revision"));
    assert_eq!(
        &*driver.events.lock(),
        &["lease-drain", "lease-deactivate", "lease-dispose"]
    );
}

#[tokio::test]
async fn in_flight_cancel_joins_all_waiters_and_disposes_before_terminal_result() {
    let (job, driver) = job(true, false, false);
    let runner = tokio::spawn({
        let job = job.clone();
        async move { job.result().await.expect("runner result") }
    });
    driver
        .entered
        .acquire()
        .await
        .expect("frame entered")
        .forget();
    let cancel = job.cancel();
    let waiter = tokio::spawn({
        let job = job.clone();
        async move { job.result().await.expect("waiter result") }
    });
    driver.release.add_permits(1);
    cancel.await.expect("cancel drained");
    assert_eq!(
        runner.await.expect("runner joined").status,
        ExportResultStatus::Cancelled
    );
    assert_eq!(
        waiter.await.expect("waiter joined").status,
        ExportResultStatus::Cancelled
    );
    assert_eq!(
        &*driver.events.lock(),
        &[
            "lease-activate",
            "initialize",
            "cancel",
            "drain",
            "lease-drain",
            "lease-deactivate",
            "lease-dispose",
        ]
    );
}

#[tokio::test]
async fn failed_cancel_cleanup_is_failed_not_a_successful_cancellation() {
    let (job, driver) = job(true, true, false);
    let runner = tokio::spawn({
        let job = job.clone();
        async move { job.result().await.expect("runner result") }
    });
    driver
        .entered
        .acquire()
        .await
        .expect("frame entered")
        .forget();
    let cancel = job.cancel();
    driver.release.add_permits(1);
    cancel.await.expect("terminal wait");
    let result = runner.await.expect("runner joined");
    assert_eq!(result.status, ExportResultStatus::Failed);
    assert!(result.output.is_none());
    assert!(
        result
            .error
            .expect("cleanup error")
            .message
            .contains("partial output")
    );
    assert_eq!(driver.events.lock().last(), Some(&"lease-dispose"));
}

#[tokio::test]
async fn session_without_export_host_reports_unavailable_instead_of_empty_media() {
    let session = InMemoryHeadlessEngine::default()
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .expect("session");
    let mut request = request();
    request.session_id = session.describe().session_id;
    let result = session
        .export(request)
        .result()
        .await
        .expect("failed result");
    assert_eq!(result.status, ExportResultStatus::Failed);
    assert_eq!(
        result.error.expect("missing host").code,
        EngineErrorCode::ProviderUnavailable
    );
    assert!(result.output.is_none());
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn native_pump_cancel_during_finalize_drains_instead_of_publishing_output() {
    let (job, driver) = job(false, false, false);
    driver.gate_finalize.store(true, Ordering::Release);
    let runner = tokio::spawn({
        let job = job.clone();
        async move { job.result().await.expect("result") }
    });
    driver
        .entered
        .acquire()
        .await
        .expect("finalize entered")
        .forget();
    let cancel = job.cancel();
    driver.release.add_permits(1);
    cancel.await.expect("cancel joined");
    let result = runner.await.expect("runner joined");
    assert_eq!(result.status, ExportResultStatus::Cancelled);
    assert!(result.output.is_none());
    assert_eq!(driver.events.lock().last(), Some(&"lease-dispose"));
}

#[tokio::test]
async fn driver_provider_must_match_document_selection_before_initialize() {
    let (job, driver) = build_job(
        Some("test.codec"),
        Some("test.codec"),
        "other.codec",
        false,
        false,
        false,
        None,
    );
    let result = job.result().await.expect("result");
    assert_eq!(result.status, ExportResultStatus::Failed);
    let error = result.error.expect("identity error");
    assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
    assert!(
        error
            .message
            .contains("does not match selected codec provider")
    );
    assert!(!driver.events.lock().contains(&"initialize"));
    assert_eq!(
        &*driver.events.lock(),
        &["lease-drain", "lease-deactivate", "lease-dispose"]
    );
}

#[tokio::test]
async fn driver_provider_must_match_leased_codec_identity_before_initialize() {
    let (job, driver) = build_job(
        None,
        Some("other.codec"),
        "test.codec",
        false,
        false,
        false,
        None,
    );
    let result = job.result().await.expect("result");
    assert_eq!(result.status, ExportResultStatus::Failed);
    let error = result.error.expect("identity error");
    assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
    assert!(
        error
            .message
            .contains("does not match leased codec provider")
    );
    assert!(!driver.events.lock().contains(&"initialize"));
    assert_eq!(
        &*driver.events.lock(),
        &["lease-drain", "lease-deactivate", "lease-dispose"]
    );
}

#[tokio::test]
async fn matching_document_selection_without_lease_initializes_selected_driver() {
    let (job, driver) = build_job(
        Some("test.codec"),
        None,
        "test.codec",
        false,
        false,
        false,
        None,
    );
    let result = job.result().await.expect("result");
    assert_eq!(result.status, ExportResultStatus::Succeeded);
    assert_eq!(result.output.expect("output").provider_id, "test.codec");
    assert_eq!(&*driver.events.lock(), &["initialize", "finalize"]);
}

#[tokio::test]
async fn explicit_driver_identity_is_trusted_when_document_and_lease_are_absent() {
    let (job, driver) = build_job(None, None, "injected.codec", false, false, false, None);
    let result = job.result().await.expect("result");
    assert_eq!(result.status, ExportResultStatus::Succeeded);
    assert_eq!(result.output.expect("output").byte_length, 128);
    assert_eq!(&*driver.events.lock(), &["initialize", "finalize"]);
}

#[tokio::test]
async fn committed_finalize_closes_cancellation_before_lease_cleanup_completes() {
    let entered = Arc::new(Semaphore::new(0));
    let release = Arc::new(Semaphore::new(0));
    let (job, driver) = build_job(
        Some("test.codec"),
        Some("test.codec"),
        "test.codec",
        false,
        false,
        false,
        Some((Arc::clone(&entered), Arc::clone(&release))),
    );
    let runner = tokio::spawn({
        let job = job.clone();
        async move { job.result().await.expect("result") }
    });
    entered
        .acquire()
        .await
        .expect("lease deactivate entered")
        .forget();
    // Finalize already committed; only lease cleanup and terminal publication remain.
    assert_eq!(job.status(), ExportJobStatus::Running);
    assert_eq!(
        &*driver.events.lock(),
        &[
            "lease-activate",
            "initialize",
            "finalize",
            "lease-deactivate",
        ]
    );
    let cancel = job.cancel();
    assert!(!driver.events.lock().contains(&"cancel"));
    release.add_permits(1);
    cancel.await.expect("committed cancel only waits");
    let result = runner.await.expect("runner joined");
    assert_eq!(result.status, ExportResultStatus::Succeeded);
    assert_eq!(result.output.expect("output").byte_length, 128);
    assert_eq!(
        &*driver.events.lock(),
        &[
            "lease-activate",
            "initialize",
            "finalize",
            "lease-deactivate",
            "lease-dispose",
        ]
    );
}

#[tokio::test]
async fn explicit_native_backend_permits_native_driver_with_web_decode_session() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(Driver {
        provider_id: "org.rimecut.native-windows".into(),
        entered: Semaphore::new(0),
        release: Semaphore::new(0),
        gate: false,
        drain_error: false,
        gate_finalize: AtomicBool::new(false),
        events: Arc::clone(&events),
    });
    let lease: Arc<dyn ProviderLease> = Arc::new(Lease {
        descriptor: ProviderDefinitionDescriptor {
            provider_id: "org.rimecut.web-codec".into(),
            capability: "runtime.media.codec/v1".into(),
            capability_version: "v1".into(),
            priority: "fallback".into(),
            platforms: vec!["test".into()],
            compatibility: None,
        },
        events: Arc::clone(&events),
        deactivate_entered: None,
        deactivate_release: None,
    });
    let provider_set =
        ProviderSetLease::from_leases(HashMap::from([("runtime.media.codec/v1".into(), lease)]));
    let mut snapshot = document_value();
    snapshot["providers"] = json!({
        "runtime.media.codec/v1": { "providerId": "org.rimecut.web-codec", "capabilityVersion": "v1" }
    });
    let mut req = request();
    if let Some(cfg) = req.encoder_config.as_mut().and_then(Value::as_object_mut) {
        cfg.insert("backend".into(), json!("native"));
    }
    let job = InMemoryExportJob::with_async_driver(
        req,
        export_plan(),
        snapshot,
        4,
        Some(provider_set),
        driver,
    );
    let result = job.result().await.expect("result");
    assert_eq!(
        result.status,
        ExportResultStatus::Succeeded,
        "unexpected error: {:?}",
        result.error
    );
    assert_eq!(result.output.expect("output").byte_length, 128);
}

#[tokio::test]
async fn explicit_concrete_native_backend_permits_matching_driver_with_web_decode_session() {
    for provider_id in ["org.rimecut.native-windows", "com.acme.vaapi-codec"] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let driver = Arc::new(Driver {
            provider_id: provider_id.into(),
            entered: Semaphore::new(0),
            release: Semaphore::new(0),
            gate: false,
            drain_error: false,
            gate_finalize: AtomicBool::new(false),
            events: Arc::clone(&events),
        });
        let lease: Arc<dyn ProviderLease> = Arc::new(Lease {
            descriptor: ProviderDefinitionDescriptor {
                provider_id: "org.rimecut.web-codec".into(),
                capability: "runtime.media.codec/v1".into(),
                capability_version: "v1".into(),
                priority: "fallback".into(),
                platforms: vec!["test".into()],
                compatibility: None,
            },
            events: Arc::clone(&events),
            deactivate_entered: None,
            deactivate_release: None,
        });
        let provider_set = ProviderSetLease::from_leases(HashMap::from([(
            "runtime.media.codec/v1".into(),
            lease,
        )]));
        let mut snapshot = document_value();
        snapshot["providers"] = json!({
            "runtime.media.codec/v1": { "providerId": "org.rimecut.web-codec", "capabilityVersion": "v1" }
        });
        let mut req = request();
        if let Some(cfg) = req.encoder_config.as_mut().and_then(Value::as_object_mut) {
            cfg.insert("backend".into(), json!(provider_id));
        }
        let job = InMemoryExportJob::with_async_driver(
            req,
            export_plan(),
            snapshot,
            4,
            Some(provider_set),
            driver,
        );
        let result = job.result().await.expect("result");
        assert_eq!(
            result.status,
            ExportResultStatus::Succeeded,
            "provider {provider_id} failed unexpectedly: {:?}",
            result.error
        );
        let output = result.output.expect("output");
        assert_eq!(output.byte_length, 128);
        assert_eq!(output.provider_id, provider_id);
    }
}

#[tokio::test]
async fn explicit_concrete_native_backend_rejects_mismatched_driver_before_initialize() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(Driver {
        provider_id: "org.rimecut.native-windows".into(),
        entered: Semaphore::new(0),
        release: Semaphore::new(0),
        gate: false,
        drain_error: false,
        gate_finalize: AtomicBool::new(false),
        events: Arc::clone(&events),
    });
    let lease: Arc<dyn ProviderLease> = Arc::new(Lease {
        descriptor: ProviderDefinitionDescriptor {
            provider_id: "org.rimecut.web-codec".into(),
            capability: "runtime.media.codec/v1".into(),
            capability_version: "v1".into(),
            priority: "fallback".into(),
            platforms: vec!["test".into()],
            compatibility: None,
        },
        events: Arc::clone(&events),
        deactivate_entered: None,
        deactivate_release: None,
    });
    let provider_set =
        ProviderSetLease::from_leases(HashMap::from([("runtime.media.codec/v1".into(), lease)]));
    let mut snapshot = document_value();
    snapshot["providers"] = json!({
        "runtime.media.codec/v1": { "providerId": "org.rimecut.web-codec", "capabilityVersion": "v1" }
    });
    let mut req = request();
    if let Some(cfg) = req.encoder_config.as_mut().and_then(Value::as_object_mut) {
        cfg.insert("backend".into(), json!("com.acme.requested"));
    }
    let job = InMemoryExportJob::with_async_driver(
        req,
        export_plan(),
        snapshot,
        4,
        Some(provider_set),
        driver.clone(),
    );
    let result = job.result().await.expect("result");
    assert_eq!(result.status, ExportResultStatus::Failed);
    let error = result.error.expect("mismatch error");
    assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
    assert!(
        error
            .message
            .contains("does not match requested codec provider"),
        "unexpected error message: {}",
        error.message
    );
    assert!(!driver.events.lock().contains(&"initialize"));
    assert_eq!(
        &*driver.events.lock(),
        &["lease-drain", "lease-deactivate", "lease-dispose"]
    );
}

#[tokio::test]
async fn explicit_web_backend_retains_document_and_lease_parity_check() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(Driver {
        provider_id: "org.rimecut.native-windows".into(),
        entered: Semaphore::new(0),
        release: Semaphore::new(0),
        gate: false,
        drain_error: false,
        gate_finalize: AtomicBool::new(false),
        events: Arc::clone(&events),
    });
    let lease: Arc<dyn ProviderLease> = Arc::new(Lease {
        descriptor: ProviderDefinitionDescriptor {
            provider_id: "org.rimecut.web-codec".into(),
            capability: "runtime.media.codec/v1".into(),
            capability_version: "v1".into(),
            priority: "fallback".into(),
            platforms: vec!["test".into()],
            compatibility: None,
        },
        events: Arc::clone(&events),
        deactivate_entered: None,
        deactivate_release: None,
    });
    let provider_set =
        ProviderSetLease::from_leases(HashMap::from([("runtime.media.codec/v1".into(), lease)]));
    let mut snapshot = document_value();
    snapshot["providers"] = json!({
        "runtime.media.codec/v1": { "providerId": "org.rimecut.web-codec", "capabilityVersion": "v1" }
    });
    let mut req = request();
    if let Some(cfg) = req.encoder_config.as_mut().and_then(Value::as_object_mut) {
        cfg.insert("backend".into(), json!("web"));
    }
    let job = InMemoryExportJob::with_async_driver(
        req,
        export_plan(),
        snapshot,
        4,
        Some(provider_set),
        driver.clone(),
    );
    let result = job.result().await.expect("result");
    assert_eq!(result.status, ExportResultStatus::Failed);
    let error = result.error.expect("web parity error");
    assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
    assert!(
        error
            .message
            .contains("does not match selected codec provider"),
        "unexpected error message: {}",
        error.message
    );
    assert!(!driver.events.lock().contains(&"initialize"));
}
