//! commandId idempotency — Rust twin of
//! `packages/api/__tests__/command-idempotency.test.ts` (Task 0.3).
//!
//! Pins the same three semantics on the Rust in-memory session:
//! replay returns the cached result without bumping revision; the
//! same id with a different payload rejects; failures are not
//! memoised (retry with the same id applies).

use rimecut_headless::{
    EngineErrorCode, HeadlessEngine, InMemoryHeadlessEngine, ProjectCommand, ProjectCommandKind,
    ProjectCommandResult, ProjectDocument, SessionOpenOptions,
};

fn seed_document() -> ProjectDocument {
    serde_json::from_value(serde_json::json!({
        "projectId": "prj-idem",
        "schemaVersion": 2,
        "revision": { "counter": 0, "hash": "0".repeat(64) },
        "metadata": {
            "title": "Idem",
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

async fn open_session() -> std::sync::Arc<dyn rimecut_headless::HeadlessSession> {
    let engine = InMemoryHeadlessEngine::default();
    engine
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session")
}

fn metadata_command(command_id: &str, revision: u64, title: &str) -> ProjectCommand {
    ProjectCommand {
        kind: ProjectCommandKind::ProjectUpdateMetadata,
        command_id: command_id.to_string(),
        expected_revision: revision,
        payload: serde_json::json!({ "title": title }),
    }
}

#[tokio::test]
async fn replaying_applied_command_returns_cached_result() {
    let session = open_session().await;

    let first = session
        .apply(metadata_command("cmd-idem-1", 0, "A"))
        .await
        .expect("apply");
    let ProjectCommandResult::Applied { next_revision, .. } = &first else {
        panic!("seed apply failed: {first:?}");
    };
    assert_eq!(next_revision.counter, 1);

    // Same id, same payload, stale-but-replayed envelope.
    let replay = session
        .apply(metadata_command("cmd-idem-1", 0, "A"))
        .await
        .expect("apply");
    match replay {
        ProjectCommandResult::Applied { next_revision, .. } => {
            assert_eq!(next_revision.counter, 1, "replay must not bump revision");
        }
        ProjectCommandResult::Unchanged { .. } => {
            panic!("legacy command must retain applied or rejected status")
        }
        other => panic!("replay must be applied, got {other:?}"),
    }
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(snapshot.revision.counter, 1);
    assert_eq!(snapshot.metadata.title, "A");
}

#[tokio::test]
async fn same_id_different_payload_rejects() {
    let session = open_session().await;

    let first = session
        .apply(metadata_command("cmd-idem-1", 0, "A"))
        .await
        .expect("apply");
    assert!(matches!(first, ProjectCommandResult::Applied { .. }));

    let conflicting = session
        .apply(metadata_command("cmd-idem-1", 0, "B"))
        .await
        .expect("apply");
    match conflicting {
        ProjectCommandResult::Failed(failure) => {
            assert_eq!(failure.error.code, EngineErrorCode::ProjectCommandRejected);
        }
        ProjectCommandResult::Unchanged { .. } => {
            panic!("legacy command must retain applied or rejected status")
        }
        other => panic!("conflict must fail, got {other:?}"),
    }
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(snapshot.metadata.title, "A");
    assert_eq!(snapshot.revision.counter, 1);
}

#[tokio::test]
async fn failed_commands_are_not_memoised() {
    let session = open_session().await;

    // Stale revision: fails before any side effect.
    let failed = session
        .apply(metadata_command("cmd-idem-2", 42, "X"))
        .await
        .expect("apply");
    assert!(
        matches!(failed, ProjectCommandResult::Failed { .. }),
        "stale must fail"
    );

    // Same id, corrected envelope: must apply.
    let retried = session
        .apply(metadata_command("cmd-idem-2", 0, "X"))
        .await
        .expect("apply");
    assert!(
        matches!(retried, ProjectCommandResult::Applied { .. }),
        "retry after failure must apply, got {retried:?}"
    );
}
