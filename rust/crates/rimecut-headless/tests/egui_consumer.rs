//! External Rust consumer acceptance (design doc §8.1 / §8.3).
//!
//! Proves a future egui frontend can consume the delivered public Rust
//! contracts directly, in-process, with no React, Tauri, WebView or CLI
//! subprocess, using ONLY APIs production hosts consume:
//!
//! - `create_timeline_engine` with an injected real `SessionRenderDriver`
//!   and real `ExportJobDriverFactory`;
//! - `begin_edit_group` / typed `execute_edit` / `undo_edit` / `redo_edit`
//!   / `snapshot` with authoritative history;
//! - `session.render` -> retained wgpu texture on the single injected
//!   `GpuContext`, with pixel readback only at the explicit test boundary;
//! - `session.export` -> a real animated GIF encoded from compositor frames
//!   (decoded back frame-by-frame in the test), progress subscription,
//!   in-flight cancel, re-export, failure drain with partial-file release,
//!   and document-snapshot immutability despite a concurrent edit;
//! - `session.release_frame` / `session.dispose` releasing every GPU lease
//!   and invoking `dispose_session` exactly through the public contract.
//!
//! The test-only provider lives in `tests/support/real_media_provider.rs`;
//! it introduces no product API. A genuinely unavailable wgpu adapter is an
//! explicit failure, never a skip.

#[path = "support/mod.rs"]
mod support;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rimecut_headless::{
    create_timeline_engine, EngineErrorCode, ExportJob, ExportJobRequest, ExportJobStatus,
    ExportResultStatus, HeadlessEngine, HeadlessSession, InMemoryEngineOptions,
    MediaSourceDescriptor, MediaSourceKind, ParamPatchValue, PayloadVersion, ProjectDocument,
    RenderSurfaceDescriptor, SessionOpenOptions, Ticks, TimelineEditCommand, TimelineMovePayload,
    TimelineParamValue, TimelineSetParamsMode, TimelineSetParamsPayload,
};
use rimecut_timeline::{build_export_plan, ExportFrameRate, ExportPlanRequest};
use serde_json::{json, Value};
use support::real_media_provider::{
    decode_gif_timed, real_gpu_media_provider, JobStats, RealGpuMediaProvider, REAL_PROVIDER_ID,
};

const CANVAS_WIDTH: u32 = 32;
const CANVAS_HEIGHT: u32 = 18;
const FPS: u32 = 10;
const DURATION_US: i64 = 1_000_000;

fn document() -> ProjectDocument {
    serde_json::from_value(json!({
        "projectId": "egui-consumer",
        "schemaVersion": 2,
        "revision": { "counter": 0, "hash": "0".repeat(64) },
        "metadata": {
            "title": "egui-consumer",
            "createdAtMs": 0,
            "updatedAtMs": 0,
            "host": { "platform": "rust-consumer", "appVersion": "0" }
        },
        "providers": {},
        "media": [],
        "renderSettings": {
            "width": CANVAS_WIDTH,
            "height": CANVAS_HEIGHT,
            "background": { "type": "color", "color": "#0000ff" }
        },
        "scenes": [{
            "sceneId": "scene-1",
            "ownerFeatureId": "rimecut.timeline",
            "payloadSchemaVersion": 1,
            "payloadHash": "0".repeat(64),
            "payload": {
                "id": "scene-1", "name": "Main", "isMain": true, "order": 0,
                "tracks": {
                    "overlay": [{
                        "id": "track-graphic", "type": "graphic",
                        "elements": [{
                            "id": "el-1", "type": "graphic", "definitionId": "rectangle",
                            "startTime": 0, "duration": 240_000,
                            "trimStart": 0, "trimEnd": 0,
                            "params": { "fill": "#ff0000" }
                        }]
                    }],
                    "main": { "id": "track-main", "type": "video", "elements": [] },
                    "audio": []
                },
                "bookmarks": [],
                "createdAt": "2026-10-13T00:00:00Z",
                "updatedAt": "2026-10-13T00:00:00Z"
            }
        }],
        "currentSceneId": "scene-1",
        "timeline": {
            "durationMicroseconds": DURATION_US,
            "frameRateNumerator": FPS,
            "frameRateDenominator": 1,
            "sampleRate": 48_000,
            "channels": 2
        }
    }))
    .expect("seed document")
}

/// Parent scene with one template clip whose embedded child scene rotates a
/// small red rectangle; the parent clip applies a non-uniform horizontal scale.
/// Graphic canonical sources are 512x512 and contain-fit the 32x18 output, so
/// scale 1 is 18x18 and 1/3 yields the desired 6x6 child rectangle.
fn template_document() -> ProjectDocument {
    let child_scene = json!({
        "id": "child-scene", "name": "Child", "isMain": false, "order": 0,
        "tracks": {
            "overlay": [{
                "id": "child-graphic", "type": "graphic",
                "elements": [{
                    "id": "child-rect", "type": "graphic", "definitionId": "rectangle",
                    "startTime": 0, "duration": 240_000,
                    "trimStart": 0, "trimEnd": 0,
                    "params": {
                        "fill": "#ff0000",
                        "transform.scaleX": 0.3333333333333333,
                        "transform.scaleY": 0.3333333333333333,
                        "transform.rotate": 45.0
                    }
                }]
            }],
            "main": { "id": "child-main", "type": "video", "elements": [] },
            "audio": []
        },
        "bookmarks": [],
        "createdAt": "2026-10-13T00:00:00Z",
        "updatedAt": "2026-10-13T00:00:00Z"
    });
    serde_json::from_value(json!({
        "projectId": "egui-consumer-template",
        "schemaVersion": 2,
        "revision": { "counter": 0, "hash": "0".repeat(64) },
        "metadata": {
            "title": "egui-consumer-template",
            "createdAtMs": 0,
            "updatedAtMs": 0,
            "host": { "platform": "rust-consumer", "appVersion": "0" }
        },
        "providers": {},
        "media": [],
        "renderSettings": {
            "width": CANVAS_WIDTH,
            "height": CANVAS_HEIGHT,
            "background": { "type": "color", "color": "#0000ff" }
        },
        "scenes": [{
            "sceneId": "scene-1",
            "ownerFeatureId": "rimecut.timeline",
            "payloadSchemaVersion": 1,
            "payloadHash": "0".repeat(64),
            "payload": {
                "id": "scene-1", "name": "Main", "isMain": true, "order": 0,
                "tracks": {
                    "overlay": [],
                    "main": {
                        "id": "track-main", "type": "video",
                        "elements": [{
                            "id": "tpl-1", "type": "template-clip",
                            "templateId": "child-scene",
                            "startTime": 0, "duration": 240_000,
                            "trimStart": 0, "trimEnd": 0,
                            "params": {
                                "transform.scaleX": 2.0,
                                "transform.scaleY": 1.0,
                                "transform.rotate": 0.0
                            },
                            "templateScene": child_scene
                        }]
                    },
                    "audio": []
                },
                "bookmarks": [],
                "createdAt": "2026-10-13T00:00:00Z",
                "updatedAt": "2026-10-13T00:00:00Z"
            }
        }],
        "currentSceneId": "scene-1",
        "timeline": {
            "durationMicroseconds": DURATION_US,
            "frameRateNumerator": FPS,
            "frameRateDenominator": 1,
            "sampleRate": 48_000,
            "channels": 2
        }
    }))
    .expect("template document")
}

async fn open_session_async(provider: &RealGpuMediaProvider) -> Arc<dyn HeadlessSession> {
    open_document_async(provider, document()).await
}

async fn open_document_async(
    provider: &RealGpuMediaProvider,
    document: ProjectDocument,
) -> Arc<dyn HeadlessSession> {
    let engine = create_timeline_engine(InMemoryEngineOptions {
        render_driver: Some(
            provider.renderer.clone() as Arc<dyn rimecut_headless::SessionRenderDriver>
        ),
        export_driver_factory: Some(provider.export_driver_factory.clone()),
        ..Default::default()
    });
    engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open session")
}

fn element_for(document: &ProjectDocument) -> &Value {
    &document.scenes[0].payload["tracks"]["overlay"][0]["elements"][0]
}

fn element_start(document: &ProjectDocument) -> i64 {
    element_for(document)["startTime"]
        .as_i64()
        .unwrap_or_else(|| panic!("element startTime missing: {document:?}"))
}

fn element_fill(document: &ProjectDocument) -> &str {
    element_for(document)["params"]["fill"]
        .as_str()
        .unwrap_or_else(|| panic!("element fill missing: {document:?}"))
}

fn move_command(element_id: &str, expected_revision: u64, start_ticks: i64) -> TimelineEditCommand {
    TimelineEditCommand::Move {
        command_id: format!("consumer-move-{start_ticks}"),
        expected_revision,
        scene_id: "scene-1".into(),
        record_history: None,
        merge_key: None,
        payload: TimelineMovePayload {
            payload_version: PayloadVersion,
            element_id: element_id.into(),
            source_track_id: Some("track-graphic".into()),
            to_track_id: "track-graphic".into(),
            start_time: Some(Ticks(start_ticks)),
            position: Some(start_ticks.max(0) as u64),
            ripple_policy: None,
        },
    }
}

fn fill_command(element_id: &str, expected_revision: u64, fill: &str) -> TimelineEditCommand {
    let mut params = BTreeMap::new();
    params.insert(
        "fill".to_string(),
        ParamPatchValue::Value(TimelineParamValue::String(fill.to_string())),
    );
    TimelineEditCommand::SetParams {
        command_id: format!("consumer-fill-{fill}"),
        expected_revision,
        scene_id: "scene-1".into(),
        record_history: None,
        merge_key: None,
        payload: TimelineSetParamsPayload {
            payload_version: PayloadVersion,
            element_id: element_id.into(),
            params,
            mode: Some(TimelineSetParamsMode::Merge),
            source_track_id: Some("track-graphic".into()),
        },
    }
}

fn pixel_at(rgba: &[u8], width: u32, height: u32, x: u32, y: u32) -> [u8; 4] {
    assert!(
        x < width && y < height,
        "pixel {x},{y} outside {width}x{height}"
    );
    let offset = ((y * width + x) * 4) as usize;
    [
        rgba[offset],
        rgba[offset + 1],
        rgba[offset + 2],
        rgba[offset + 3],
    ]
}

fn assert_color(actual: [u8; 4], expected: [u8; 4], tolerance: u8, label: &str) {
    let within = actual
        .iter()
        .zip(expected.iter())
        .all(|(actual, expected)| actual.abs_diff(*expected) <= tolerance);
    assert!(
        within,
        "{label}: expected ~{expected:?} but read {actual:?} (tolerance {tolerance})"
    );
}

fn render_request(session_id: &str, time_us: i64) -> rimecut_headless::SessionRenderRequest {
    rimecut_headless::SessionRenderRequest {
        session_id: session_id.into(),
        surface_id: "preview".into(),
        scene_id: None,
        time_us,
        width: CANVAS_WIDTH,
        height: CANVAS_HEIGHT,
        render_payload: None,
        scale: None,
        sources: Vec::new(),
        cancelled: false,
    }
}

async fn attach_surface(session: &Arc<dyn HeadlessSession>) {
    session
        .attach_surface(RenderSurfaceDescriptor {
            surface_id: "preview".into(),
            kind: "headless-texture".into(),
            width: CANVAS_WIDTH,
            height: CANVAS_HEIGHT,
            version: 1,
        })
        .await
        .expect("attach preview surface");
}

fn export_request(
    session_id: &str,
    job_id: &str,
    destination: &Path,
    revision: u64,
) -> ExportJobRequest {
    ExportJobRequest {
        session_id: session_id.into(),
        job_id: job_id.into(),
        scene_id: "scene-1".into(),
        destination: MediaSourceDescriptor {
            media_id: "out".into(),
            kind: MediaSourceKind::NativePath,
            locator: destination.display().to_string(),
            mime_type: Some("image/gif".into()),
            telemetry: None,
        },
        start_us: 0,
        end_us: DURATION_US,
        document_revision: Some(revision),
        provider_set_id: None,
        encoder_config: Some(json!({
            "fps": { "numerator": FPS, "denominator": 1 },
            "includeAudio": false,
            "includeTailFrame": false
        })),
    }
}

fn expected_frame_count() -> i64 {
    build_export_plan(&ExportPlanRequest {
        payload_version: 1,
        duration_ticks: 120_000,
        fps: ExportFrameRate {
            numerator: FPS,
            denominator: 1,
        },
        sample_rate: None,
        audio_window_size_ms: None,
        include_tail_frame: false,
    })
    .expect("export plan")
    .frame_count
}

/// Isolated temporary GIF destination that removes itself even when an
/// assertion panics.
struct TempGif(PathBuf);

impl TempGif {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        Self(std::env::temp_dir().join(format!(
            "rimecut-egui-consumer-{}-{name}-{nanos}.gif",
            std::process::id()
        )))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempGif {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_rust_consumer_renders_nested_template_group_on_real_gpu() {
    let provider = real_gpu_media_provider();
    let session = open_document_async(&provider, template_document()).await;
    let session_id = session.describe().session_id.clone();
    attach_surface(&session).await;

    let rendered = session
        .render(render_request(&session_id, 0))
        .await
        .expect("nested template frame renders");
    assert_eq!(rendered.frames.len(), 1);
    let frame_id = rendered.frames[0].handle.frame_id.clone();
    assert_eq!(provider.renderer.live_frame_count(), 1);
    let (width, height, rgba) = provider
        .renderer
        .read_frame_rgba(&frame_id)
        .expect("readback")
        .expect("retained nested template texture");

    // Centred red diamond from the child scene, rendered offscreen by the
    // Rust scene contract and composited through the parent template group.
    assert_color(
        pixel_at(&rgba, width, height, 16, 9),
        [255, 0, 0, 255],
        40,
        "nested template child centre",
    );
    // (22, 9) is only covered when the parent group's horizontal 2x scale is
    // applied to the whole offscreen group; no host geometry was recomputed.
    assert_color(
        pixel_at(&rgba, width, height, 22, 9),
        [255, 0, 0, 255],
        40,
        "non-uniform parent group scale widens the nested frame",
    );
    // (20, 11) is inside the child's *unrotated* rectangle but outside the
    // 45-degree rotated rectangle, proving nested rotation came from Rust.
    let rotated_away = pixel_at(&rgba, width, height, 20, 11);
    assert!(
        !(rotated_away[0] > 150 && rotated_away[1] < 80 && rotated_away[2] < 80),
        "child rotation leaves (20,11) outside the red diamond, read {rotated_away:?}"
    );

    session
        .release_frame(&frame_id)
        .await
        .expect("release frame");
    assert_eq!(
        provider.renderer.live_frame_count(),
        0,
        "nested lease released"
    );
    assert!(
        provider
            .renderer
            .read_frame_rgba(&frame_id)
            .expect("post-release readback")
            .is_none(),
        "nested template texture released"
    );
    session.dispose().await.expect("dispose session");
    assert!(provider.renderer.disposed_sessions().contains(&session_id));
}

fn wait_for_entered_gate(stats: &Arc<JobStats>) {
    // A short blocking wait is intentional: the export job runs on the other
    // worker thread and every real frame must go through the compositor.
    for _ in 0..5_000 {
        if stats.entered_first_frame() {
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    panic!("real export driver never entered its first frame");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_rust_consumer_edits_renders_and_reads_back_real_gpu_textures() {
    let provider = real_gpu_media_provider();
    // The renderer and export driver MUST share this exact context.
    assert!(Arc::ptr_eq(
        provider.renderer.gpu_context(),
        provider.control.gpu_context()
    ));
    assert!(Arc::ptr_eq(
        &provider.context,
        provider.renderer.gpu_context()
    ));

    let session = open_session_async(&provider).await;
    let session_id = session.describe().session_id.clone();
    attach_surface(&session).await;

    // Authoritative grouped edit history through the public typed commands.
    session
        .begin_edit_group("consumer grouped move + fill")
        .await
        .expect("begin edit group");
    let revision = session.snapshot().await.expect("snapshot").revision.counter;
    let moved = session
        .execute_edit(move_command("el-1", revision, 12_000))
        .await
        .expect("move applies");
    assert!(
        matches!(moved, rimecut_headless::TimelineEditResult::Applied { .. }),
        "move applied: {moved:?}"
    );
    let revision = session.snapshot().await.expect("snapshot").revision.counter;
    let filled = session
        .execute_edit(fill_command("el-1", revision, "#00ff00"))
        .await
        .expect("fill applies");
    assert!(
        matches!(filled, rimecut_headless::TimelineEditResult::Applied { .. }),
        "fill applied: {filled:?}"
    );
    session.end_edit_group().await.expect("end edit group");

    let grouped = session.snapshot().await.expect("snapshot");
    assert_eq!(element_start(&grouped), 12_000);
    assert_eq!(element_fill(&grouped), "#00ff00");

    // One undo must revert BOTH edits recorded in the group.
    let undo = session.undo_edit().await.expect("undo applies");
    assert_eq!(
        serde_json::to_value(&undo).expect("undo json")["status"].as_str(),
        Some("applied"),
        "undo applied: {undo:?}"
    );
    let undone = session.snapshot().await.expect("snapshot");
    assert_eq!(element_start(&undone), 0, "group undo restored startTime");
    assert_eq!(element_fill(&undone), "#ff0000", "group undo restored fill");

    let redo = session.redo_edit().await.expect("redo applies");
    assert_eq!(
        serde_json::to_value(&redo).expect("redo json")["status"].as_str(),
        Some("applied"),
        "redo applied: {redo:?}"
    );
    let redone = session.snapshot().await.expect("snapshot");
    assert_eq!(element_start(&redone), 12_000);
    assert_eq!(element_fill(&redone), "#00ff00");

    // 500 ms: the moved graphic is active and must be the green fill.
    let rendered = session
        .render(render_request(&session_id, 500_000))
        .await
        .expect("real GPU render");
    assert_eq!(rendered.frames.len(), 1, "one retained frame");
    let handle = &rendered.frames[0].handle;
    assert_eq!(handle.owner_provider_id, REAL_PROVIDER_ID);
    assert_eq!(handle.gpu_interop, "wgpu-texture");
    assert_eq!((handle.width, handle.height), (CANVAS_WIDTH, CANVAS_HEIGHT));
    assert_eq!(provider.renderer.live_frame_count(), 1);

    // Explicit test-boundary readback from the independent GPU consumer.
    let (width, height, rgba) = provider
        .renderer
        .read_frame_rgba(&handle.frame_id)
        .expect("readback")
        .expect("retained texture present");
    assert_eq!((width, height), (CANVAS_WIDTH, CANVAS_HEIGHT));
    assert_color(
        pixel_at(&rgba, width, height, width / 2, height / 2),
        [0, 255, 0, 255],
        4,
        "green graphic fill at 500 ms",
    );
    // A 512-square graphic is contain-fit (18x18 at scale 1 on a 32x18
    // canvas), never stretched across the full canvas width.
    assert_color(
        pixel_at(&rgba, width, height, 2, 9),
        [0, 0, 255, 255],
        4,
        "graphic contain-fit leaves the blue background at x=2",
    );

    let frame_id = handle.frame_id.clone();
    session
        .release_frame(&frame_id)
        .await
        .expect("release frame");
    assert_eq!(provider.renderer.live_frame_count(), 0, "lease released");
    assert!(
        provider
            .renderer
            .read_frame_rgba(&frame_id)
            .expect("post-release readback")
            .is_none(),
        "released texture is gone"
    );
    // Idempotent release remains a no-op.
    session
        .release_frame(&frame_id)
        .await
        .expect("idempotent release");

    // 0 ms: the graphic starts at 100 ms, so the blue background is visible.
    let idle = session
        .render(render_request(&session_id, 0))
        .await
        .expect("background render");
    let idle_id = idle.frames[0].handle.frame_id.clone();
    let (width, height, idle_pixels) = provider
        .renderer
        .read_frame_rgba(&idle_id)
        .expect("readback")
        .expect("retained background texture");
    assert_color(
        pixel_at(&idle_pixels, width, height, width / 2, height / 2),
        [0, 0, 255, 255],
        4,
        "blue background before the graphic starts",
    );
    session
        .release_frame(&idle_id)
        .await
        .expect("release idle frame");

    session.dispose().await.expect("dispose session");
    assert_eq!(provider.renderer.live_frame_count(), 0);
    assert!(
        provider.renderer.disposed_sessions().contains(&session_id),
        "dispose_session surfaced through the public Session contract"
    );
    assert!(provider.renderer.released_frame_count() >= 2);
    let after_dispose = session
        .render(render_request(&session_id, 0))
        .await
        .expect_err("disposed session cannot render");
    assert_eq!(after_dispose.code, EngineErrorCode::SessionDisposed);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_rust_consumer_exports_real_gif_ignoring_a_concurrent_edit() {
    let provider = real_gpu_media_provider();
    let session = open_session_async(&provider).await;
    let session_id = session.describe().session_id.clone();
    attach_surface(&session).await;

    let before = session.snapshot().await.expect("snapshot");
    let bound_revision = before.revision.counter;

    let destination = TempGif::new("frozen");
    let request = export_request(
        &session_id,
        "consumer-gif-frozen",
        destination.path(),
        bound_revision,
    );

    // Hold the first encoded frame so the concurrent edit lands while the
    // export job is genuinely in flight.
    provider.control.arm_gate_on_first_frame();
    let job = session.export(request);
    let stats = provider
        .control
        .job("consumer-gif-frozen")
        .expect("factory created real GIF job stats");
    let events: Arc<Mutex<Vec<rimecut_headless::ExportProgressUpdate>>> =
        Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let _subscription = job.progress(Arc::new(move |update| {
        if let Ok(mut events) = sink.lock() {
            events.push(update);
        }
    }));

    let task_job = job.clone();
    let result_task = tokio::spawn(async move { task_job.result().await.expect("export result") });
    wait_for_entered_gate(&stats);

    // Concurrent public edit on the live session: blue fill, same revision
    // guard the export was bound to.
    let edited = session
        .execute_edit(fill_command("el-1", bound_revision, "#0000ff"))
        .await
        .expect("concurrent fill applies");
    assert!(
        matches!(edited, rimecut_headless::TimelineEditResult::Applied { .. }),
        "concurrent edit applied: {edited:?}"
    );
    provider.control.notify_gate();

    let result = result_task.await.expect("export task");
    assert_eq!(result.status, ExportResultStatus::Succeeded, "{result:?}");
    let output = result.output.expect("real GIF output");
    assert_eq!(output.mime_type, "image/gif");
    assert_eq!(output.provider_id, REAL_PROVIDER_ID);
    let file_bytes = std::fs::metadata(destination.path())
        .expect("gif file exists")
        .len();
    assert!(output.byte_length > 0, "real encoded bytes: {output:?}");
    assert_eq!(
        output.byte_length, file_bytes,
        "reported bytes are real bytes"
    );
    assert_eq!(stats.frames_encoded(), expected_frame_count() as u64);
    assert_eq!(stats.snapshot_revision(), bound_revision);
    assert!(!stats.drained(), "successful export keeps its output");

    let encoded = std::fs::read(destination.path()).expect("read encoded gif");
    assert!(
        encoded.starts_with(b"GIF89a") || encoded.starts_with(b"GIF87a"),
        "real GIF signature, got {:?}",
        &encoded[..encoded.len().min(6)]
    );

    // Decode the real file and verify frame count, per-frame timing and the
    // pre-edit red pixels even though the live document is now blue.
    let frames = decode_gif_timed(destination.path()).expect("decode real gif");
    assert_eq!(frames.len() as i64, expected_frame_count());
    for (index, (width, height, _, delay_ms)) in frames.iter().enumerate() {
        assert_eq!((*width, *height), (CANVAS_WIDTH, CANVAS_HEIGHT));
        assert!(
            (delay_ms - 100.0).abs() < 0.01,
            "frame {index} carries the 10 fps timestamp, got {delay_ms} ms"
        );
    }
    for index in [0usize, frames.len() - 1] {
        let (width, height, rgba, _) = &frames[index];
        assert_color(
            pixel_at(rgba, *width, *height, width / 2, height / 2),
            [255, 0, 0, 255],
            60,
            &format!("exported frame {index} used the bound document (red fill)"),
        );
    }

    // The live session really did receive the concurrent edit.
    let after = session.snapshot().await.expect("snapshot");
    assert_eq!(element_fill(&after), "#0000ff");
    assert!(after.revision.counter > bound_revision);
    let live = session
        .render(render_request(&session_id, 0))
        .await
        .expect("live render after edit");
    let live_id = live.frames[0].handle.frame_id.clone();
    let (width, height, live_pixels) = provider
        .renderer
        .read_frame_rgba(&live_id)
        .expect("readback")
        .expect("live texture");
    assert_color(
        pixel_at(&live_pixels, width, height, width / 2, height / 2),
        [0, 0, 255, 255],
        4,
        "live document renders the concurrent blue fill",
    );
    session
        .release_frame(&live_id)
        .await
        .expect("release live frame");

    let updates = events.lock().expect("progress events");
    assert!(
        updates
            .iter()
            .any(|update| update.status == ExportJobStatus::Running && update.completed_us > 0),
        "progress reports in-flight encoded work: {updates:?}"
    );
    assert_eq!(
        updates.last().map(|update| update.status),
        Some(ExportJobStatus::Succeeded)
    );
    drop(updates);

    session.dispose().await.expect("dispose session");
    drop(destination);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_rust_consumer_cancels_in_flight_export_and_reexports_real_gif() {
    let provider = real_gpu_media_provider();
    let session = open_session_async(&provider).await;
    let session_id = session.describe().session_id.clone();
    attach_surface(&session).await;

    let cancelled_path = TempGif::new("cancelled");
    let revision = session.snapshot().await.expect("snapshot").revision.counter;
    provider.control.arm_gate_on_first_frame();
    let job = session.export(export_request(
        &session_id,
        "consumer-gif-cancel",
        cancelled_path.path(),
        revision,
    ));
    let stats = provider
        .control
        .job("consumer-gif-cancel")
        .expect("real GIF job stats");
    let task_job = job.clone();
    let result_task = tokio::spawn(async move { task_job.result().await.expect("cancel result") });

    wait_for_entered_gate(&stats);
    job.cancel().await.expect("in-flight cancel");
    let result = result_task.await.expect("cancel task");
    assert_eq!(result.status, ExportResultStatus::Cancelled, "{result:?}");
    assert!(result.output.is_none(), "cancelled export has no output");
    assert!(stats.cancelled(), "driver observed the cancel request");
    assert!(stats.drained(), "driver drain ran after cancellation");
    assert!(
        !cancelled_path.path().exists(),
        "drain removed the partial GIF at {}",
        cancelled_path.path().display()
    );

    // Re-export after the cancelled job on the same session.
    let reexport_path = TempGif::new("reexport");
    let revision = session.snapshot().await.expect("snapshot").revision.counter;
    let reexport_job = session.export(export_request(
        &session_id,
        "consumer-gif-reexport",
        reexport_path.path(),
        revision,
    ));
    let reexport_stats = provider
        .control
        .job("consumer-gif-reexport")
        .expect("re-export stats");
    let result = reexport_job.result().await.expect("re-export result");
    assert_eq!(result.status, ExportResultStatus::Succeeded, "{result:?}");
    let output = result.output.expect("re-export output");
    assert!(output.byte_length > 0);
    assert_eq!(output.byte_length, reexport_stats.file_bytes());
    assert_eq!(
        reexport_stats.frames_encoded(),
        expected_frame_count() as u64
    );
    let frames = decode_gif_timed(reexport_path.path()).expect("decode re-exported gif");
    assert_eq!(frames.len() as i64, expected_frame_count());
    assert_color(
        pixel_at(
            &frames[0].2,
            frames[0].0,
            frames[0].1,
            frames[0].0 / 2,
            frames[0].1 / 2,
        ),
        [255, 0, 0, 255],
        60,
        "re-exported red frame",
    );

    session.dispose().await.expect("dispose session");
    drop(reexport_path);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_rust_consumer_drains_failed_export_and_releases_gpu_leases() {
    let provider = real_gpu_media_provider();
    let session = open_session_async(&provider).await;
    let session_id = session.describe().session_id.clone();
    attach_surface(&session).await;

    let destination = TempGif::new("failed");
    let before = session.snapshot().await.expect("snapshot");
    let revision = before.revision.counter;
    provider.control.arm_failure_after_frames(2);
    let job = session.export(export_request(
        &session_id,
        "consumer-gif-failure",
        destination.path(),
        revision,
    ));
    let stats = provider
        .control
        .job("consumer-gif-failure")
        .expect("failure job stats");
    let result = job.result().await.expect("failure result");
    assert_eq!(result.status, ExportResultStatus::Failed, "{result:?}");
    assert!(result.output.is_none(), "failed export exposes no output");
    assert_eq!(
        result.error.as_ref().map(|error| error.code),
        Some(EngineErrorCode::ExportFailed)
    );
    assert_eq!(stats.frames_encoded(), 2);
    assert!(stats.drained(), "failure path drained the driver");
    assert!(
        !destination.path().exists(),
        "failure drain removed the partial file {}",
        destination.path().display()
    );
    let after = session.snapshot().await.expect("snapshot");
    assert_eq!(
        serde_json::to_value(&before).expect("before"),
        serde_json::to_value(&after).expect("after"),
        "failed export never mutates the document"
    );

    // The session remains usable and still releases all GPU leases.
    let rendered = session
        .render(render_request(&session_id, 0))
        .await
        .expect("render after failed export");
    let frame_id = rendered.frames[0].handle.frame_id.clone();
    assert_eq!(provider.renderer.live_frame_count(), 1);
    session
        .release_frame(&frame_id)
        .await
        .expect("release frame");
    assert_eq!(provider.renderer.live_frame_count(), 0);
    session.dispose().await.expect("dispose session");
    assert!(provider.renderer.disposed_sessions().contains(&session_id));
    assert_eq!(provider.renderer.live_frame_count(), 0);
}
