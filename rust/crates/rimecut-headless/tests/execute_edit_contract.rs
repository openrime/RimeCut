//! Session.executeEdit contract — Rust twin of
//! `packages/api/__tests__/execute-edit-contract.test.ts` (Task 0.4).
//!
//! The trait default returns a structured `EditCommandUnsupported`
//! failure; the in-memory session inherits it until the Phase 1
//! executor lands. The failure must not mutate the document.

use rimecut_headless::{
    parse_timeline_edit_command, EngineErrorCode, HeadlessEngine, InMemoryHeadlessEngine,
    SessionOpenOptions, TimelineEditResult,
};

fn seed_document() -> rimecut_headless::ProjectDocument {
    serde_json::from_value(serde_json::json!({
        "projectId": "prj-edit",
        "schemaVersion": 2,
        "revision": { "counter": 3, "hash": "0".repeat(64) },
        "metadata": {
            "title": "Edit",
            "createdAtMs": 0,
            "updatedAtMs": 0,
            "host": { "platform": "test", "appVersion": "0.4.0" }
        },
        "providers": {},
        "timeline": {
            "durationMicroseconds": 1_000_000,
            "frameRateNumerator": 30,
            "frameRateDenominator": 1,
            "sampleRate": 48_000,
            "channels": 2
        },
        "scenes": []
    }))
    .expect("seed document")
}

fn trim_command() -> rimecut_headless::TimelineEditCommand {
    parse_timeline_edit_command(&serde_json::json!({
        "kind": "timeline.trim",
        "commandId": "cmd-edit-1",
        "expectedRevision": 3,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "elementId": "element-clip-a",
            "duration": 90_000
        }
    }))
    .expect("fixture trim command")
}

#[tokio::test]
async fn in_memory_session_reports_edit_command_unsupported() {
    let engine = InMemoryHeadlessEngine::default();
    let session = engine
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session");

    let result = session
        .execute_edit(trim_command())
        .await
        .expect("execute_edit transport");
    match result {
        TimelineEditResult::Failed { command_id, error } => {
            assert_eq!(command_id, "cmd-edit-1");
            assert_eq!(error.code, EngineErrorCode::EditCommandUnsupported);
        }
        TimelineEditResult::Applied { .. } => {
            panic!("expected unsupported failure before Phase 1 executor")
        }
        TimelineEditResult::Unchanged { .. } => panic!("unsupported executor must reject"),
    }
    // The failure must not mutate the document.
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(snapshot.revision.counter, 3);
}

#[tokio::test]
async fn error_code_serialises_as_kebab_case_wire_tag() {
    let error = rimecut_headless::EngineError::new(EngineErrorCode::EditCommandUnsupported, "x");
    let wire = serde_json::to_value(&error).expect("serialise");
    assert_eq!(wire["code"], "edit-command-unsupported");
}
