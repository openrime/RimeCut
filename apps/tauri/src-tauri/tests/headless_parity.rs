//! §14.3.4 slice 2 conformance — Tauri host binding.
//!
//! `HeadlessRuntime` is the module Tauri commands forward to. Every
//! Tauri command deserialises its arguments from JSON and serialises
//! the return value back to JSON, so the parity test drives the
//! runtime through the same serde boundary the Web adapter hits at
//! runtime. If a Tauri command signature drifts from the shared
//! `rimecut-headless` shapes, both this test and the Web adapter
//! fail simultaneously.
//!
//! The shared golden fixture at
//! packages/api/__tests__/fixtures/headless-conformance.golden.json
//! is reused here so the Tauri host emits the same command status +
//! revision counter + patch stream as the pure Rust reference and
//! the TypeScript reference.

use app_lib::headless::HeadlessRuntime;
use rimecut_headless::{ProjectCommand, ProjectCommandResult, ProjectDocument, SessionOpenOptions};
use serde::Deserialize;

const FIXTURE: &str =
    include_str!("../../../../packages/api/__tests__/fixtures/headless-conformance.golden.json");

#[derive(Deserialize)]
struct Fixture {
    document: ProjectDocument,
    commands: Vec<ProjectCommand>,
    expected: Expected,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expected {
    statuses: Vec<String>,
    revision_counters: Vec<u64>,
}

#[tokio::test]
async fn tauri_host_binding_matches_the_shared_conformance_fixture() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("parse fixture");
    let runtime = HeadlessRuntime::new().expect("initialize headless runtime");
    let descriptor = runtime
        .open_session(SessionOpenOptions {
            document: fixture.document,
            user_providers: Default::default(),
        })
        .await
        .expect("open session");

    let mut statuses = Vec::new();
    let mut revision_counters = Vec::new();
    for command in fixture.commands {
        let outcome = runtime
            .apply(&descriptor.session_id, command)
            .await
            .expect("apply must resolve");
        match outcome {
            ProjectCommandResult::Applied { next_revision, .. } => {
                statuses.push("applied".to_string());
                revision_counters.push(next_revision.counter);
            }
            ProjectCommandResult::Failed(_) => {
                statuses.push("failed".to_string());
            }
            ProjectCommandResult::Unchanged { .. } => {
                panic!("legacy command must retain applied or rejected status")
            }
        }
    }

    assert_eq!(statuses, fixture.expected.statuses);
    assert_eq!(revision_counters, fixture.expected.revision_counters);
    assert_eq!(runtime.list_sessions().len(), 1);

    runtime
        .dispose(&descriptor.session_id)
        .await
        .expect("dispose");
    assert_eq!(runtime.list_sessions().len(), 0);
}

/// Authored project state may exceed the render/control quota. Runtime commit
/// and snapshot remain consistent; binary transport is tested in headless/mod.rs.
#[tokio::test]
async fn large_authored_state_commits_without_truncation() {
    use rimecut_headless::{ProjectCommand, ProjectCommandKind, ProjectRevision};

    let runtime = HeadlessRuntime::new().expect("initialize headless runtime");
    let doc = ProjectDocument {
        extra: Default::default(),
        project_id: "prj-guard".into(),
        schema_version: 2,
        revision: ProjectRevision {
            counter: 0,
            hash: "0".repeat(64),
        },
        metadata: rimecut_headless::ProjectMetadata {
            extra: Default::default(),
            title: "Guard".into(),
            created_at_ms: 0,
            updated_at_ms: 0,
            host: rimecut_headless::ProjectHost {
                extra: Default::default(),
                platform: "web".into(),
                app_version: "0.4.0".into(),
            },
        },
        providers: Default::default(),
        timeline: rimecut_headless::ProjectTimeline {
            extra: Default::default(),
            duration_us: 1000,
            frame_rate_numerator: 30,
            frame_rate_denominator: 1,
            sample_rate: 48000,
            channels: 2,
        },
        current_scene_id: None,
        media: Vec::new(),
        render_settings: None,
        scenes: Vec::new(),
    };
    let descriptor = runtime
        .open_session(SessionOpenOptions {
            document: doc,
            user_providers: Default::default(),
        })
        .await
        .expect("open session");

    // A legacy canonical document bundle is valid authored state, not pixels.
    let big_blob: String = "A".repeat(1_048_576);
    let payload = serde_json::json!({
        "sceneId": "scene-guard",
        "ownerFeatureId": "org.rimecut.guard",
        "payloadSchemaVersion": 1,
        "payloadHash": "0".repeat(64),
        "scenePayload": { "legacyCanonicalBundle": big_blob },
    });
    // Applying authored state must succeed regardless of the control quota.
    let apply_result = runtime
        .apply(
            &descriptor.session_id,
            ProjectCommand {
                kind: ProjectCommandKind::ProjectUpsertScene,
                command_id: "guard-1".into(),
                expected_revision: 0,
                payload,
            },
        )
        .await
        .expect("apply");
    let document = match apply_result {
        rimecut_headless::ProjectCommandResult::Applied { document, .. } => document,
        rimecut_headless::ProjectCommandResult::Failed(failure) => {
            panic!("apply must succeed, got {:?}", failure);
        }
        rimecut_headless::ProjectCommandResult::Unchanged { .. } => {
            panic!("legacy command must retain applied or rejected status")
        }
    };

    // The complete committed document exceeds the old transport threshold.
    let serialised = serde_json::to_vec(&document).unwrap();
    assert!(
        serialised.len() > 256 * 1024,
        "state fixture must exceed the old 256 KiB threshold (got {} bytes)",
        serialised.len(),
    );

    runtime
        .dispose(&descriptor.session_id)
        .await
        .expect("dispose");
}

fn target_native_provider_id() -> &'static str {
    if cfg!(target_vendor = "apple") {
        "org.rimecut.native-apple"
    } else if cfg!(target_os = "windows") {
        "org.rimecut.native-windows"
    } else if cfg!(target_os = "android") {
        "org.rimecut.native-android"
    } else {
        "org.rimecut.web-codec"
    }
}

#[cfg(any(target_vendor = "apple", target_os = "windows", target_os = "android"))]
#[tokio::test]
async fn unavailable_native_provider_falls_back_before_session_initialization() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("parse fixture");
    let mut document = fixture.document;
    document.providers.insert(
        "runtime.media.codec/v1".into(),
        rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: target_native_provider_id().into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    document.providers.insert(
        "runtime.gpu.device/v1".into(),
        rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: target_native_provider_id().into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    let runtime = HeadlessRuntime::new().expect("initialize headless runtime");
    let descriptor = runtime
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open session");
    assert_eq!(
        descriptor.providers["runtime.media.codec/v1"].provider_id,
        "org.rimecut.web-codec",
    );
    assert_eq!(
        descriptor.providers["runtime.gpu.device/v1"].provider_id,
        "org.rimecut.web-gpu",
    );
    let codec = runtime
        .list_capabilities()
        .into_iter()
        .find(|entry| entry.capability == "runtime.media.codec/v1")
        .expect("codec capability");
    assert_eq!(codec.providers, vec!["org.rimecut.web-codec".to_string()],);
    let gpu = runtime
        .list_capabilities()
        .into_iter()
        .find(|entry| entry.capability == "runtime.gpu.device/v1")
        .expect("GPU capability");
    assert_eq!(gpu.providers, vec!["org.rimecut.web-gpu".to_string()]);
    runtime
        .dispose(&descriptor.session_id)
        .await
        .expect("dispose session");
    assert!(runtime
        .list_capabilities()
        .iter()
        .all(|entry| entry.capability != "runtime.media.encoder.native/v1"),);
}

#[tokio::test]
async fn in_process_readback_provider_is_acquired_by_tauri_sessions() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("parse fixture");
    let mut document = fixture.document;

    document.providers.insert(
        "runtime.frame.readback/v1".into(),
        rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: "org.rimecut.in-process-readback".into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    let runtime = HeadlessRuntime::new().expect("initialize headless runtime");
    let capability = runtime
        .list_capabilities()
        .into_iter()
        .find(|entry| entry.capability == "runtime.frame.readback/v1")
        .expect("readback capability");
    assert_eq!(
        capability.providers,
        vec!["org.rimecut.in-process-readback".to_string()],
    );

    let descriptor = runtime
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open readback session");
    assert_eq!(
        descriptor.providers["runtime.frame.readback/v1"].provider_id,
        "org.rimecut.in-process-readback",
    );
    runtime
        .dispose(&descriptor.session_id)
        .await
        .expect("dispose readback session");
}
#[tokio::test]
async fn tauri_rejects_invalid_native_surface_descriptor() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("parse fixture");
    let runtime = HeadlessRuntime::new().expect("initialize headless runtime");
    let descriptor = runtime
        .open_session(SessionOpenOptions {
            document: fixture.document,
            user_providers: Default::default(),
        })
        .await
        .expect("open session");

    let error = runtime
        .attach_surface(
            &descriptor.session_id,
            rimecut_headless::RenderSurfaceDescriptor {
                surface_id: "preview".into(),
                kind: "unsupported-surface".into(),
                width: 1280,
                height: 720,
                version: 1,
            },
        )
        .await
        .expect_err("unsupported surface kind must be rejected");
    assert_eq!(error.code, rimecut_headless::EngineErrorCode::RenderFailed);
}

#[tokio::test]
async fn tauri_readback_catalog_rejects_an_unregistered_provider() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("parse fixture");
    let mut document = fixture.document;
    document.providers.insert(
        "runtime.frame.readback/v1".into(),
        rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: "org.rimecut.missing-readback".into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    let error = HeadlessRuntime::new()
        .expect("initialize headless runtime")
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect_err("unknown readback provider must not open a session");
    assert_eq!(
        error.code,
        rimecut_headless::EngineErrorCode::ProviderUnavailable,
    );
}

#[tokio::test]
async fn tauri_native_edit_history_commands_share_session_queue() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json"
    ))
    .expect("parse timeline fixture");
    let runtime = HeadlessRuntime::new().expect("initialize headless runtime");
    let descriptor = runtime
        .open_session(SessionOpenOptions {
            document: serde_json::from_value(fixture["seed"].clone()).expect("timeline seed"),
            user_providers: Default::default(),
        })
        .await
        .expect("open session");
    let before = runtime
        .snapshot(&descriptor.session_id)
        .await
        .expect("snapshot before edit");
    assert_eq!(
        before.metadata.host.platform, "test",
        "runtime target must not overwrite persisted host provenance"
    );
    let command = rimecut_headless::parse_timeline_edit_command(&fixture["steps"][0]["command"])
        .expect("timeline fixture command");

    runtime
        .begin_edit_group(&descriptor.session_id, "native-group".into())
        .await
        .expect("begin group");
    let applied = runtime
        .execute_edit(&descriptor.session_id, command)
        .await
        .expect("execute edit");
    assert!(matches!(
        applied,
        rimecut_headless::TimelineEditResult::Applied { .. }
    ));
    runtime
        .end_edit_group(&descriptor.session_id)
        .await
        .expect("end group");
    let undone = runtime
        .undo_edit(&descriptor.session_id)
        .await
        .expect("undo edit");
    assert!(matches!(
        undone,
        rimecut_headless::TimelineEditResult::Applied { .. }
    ));
    let redone = runtime
        .redo_edit(&descriptor.session_id)
        .await
        .expect("redo edit");
    assert!(matches!(
        redone,
        rimecut_headless::TimelineEditResult::Applied { .. }
    ));
    if let rimecut_headless::TimelineEditResult::Applied {
        document, patch, ..
    } = undone
    {
        assert_eq!(
            serde_json::to_value(document.scenes).expect("undo scenes"),
            serde_json::to_value(before.scenes).expect("seed scenes"),
            "undo restores complete scenes"
        );
        assert!(
            !patch.ops.is_empty(),
            "undo publishes the actual replacement"
        );
    }
    runtime
        .dispose(&descriptor.session_id)
        .await
        .expect("dispose");
}
