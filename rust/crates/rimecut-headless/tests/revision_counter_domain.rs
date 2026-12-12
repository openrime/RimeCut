use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, EngineErrorCode, HeadlessEngine,
    InMemoryEngineOptions, ProjectCommand, ProjectCommandKind, ProjectCommandResult,
    ProjectDocument, ProjectRevision, SessionOpenOptions, TimelineEditResult,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const MAX: u64 = 9_007_199_254_740_991;
fn document(counter: u64) -> ProjectDocument {
    serde_json::from_value(json!({
        "projectId":"revision-domain", "schemaVersion":2, "revision":{"counter":counter,"hash":"opaque"},
        "metadata":{"title":"Test","createdAtMs":0,"updatedAtMs":0,"host":{"platform":"test","appVersion":"0.5.0"}},
        "providers":{}, "timeline":{"durationMicroseconds":1_000_000,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48_000,"channels":2},
        "scenes":[{"sceneId":"scene","ownerFeatureId":"rimecut.timeline","payloadSchemaVersion":1,"payloadHash":"opaque","payload":{"id":"scene","name":"main","isMain":true,"order":0,"tracks":{"overlay":[],"audio":[],"main":{"id":"main","name":"Main","type":"video","hidden":false,"elements":[{"id":"clip","name":"clip","type":"video","startTime":0,"duration":240_000,"trimStart":0,"trimEnd":0,"params":{},"mediaId":"media","sourceDuration":240_000}]}},"bookmarks":[],"createdAt":"2026-10-13T00:00:00Z","updatedAt":"2026-10-13T00:00:00Z"}}]
    })).unwrap()
}
fn metadata(id: &str, revision: u64, title: &str) -> ProjectCommand {
    ProjectCommand {
        kind: ProjectCommandKind::ProjectUpdateMetadata,
        command_id: id.into(),
        expected_revision: revision,
        payload: json!({"title":title}),
    }
}
fn trim(id: &str, revision: u64, duration: u64) -> rimecut_headless::TimelineEditCommand {
    parse_timeline_edit_command(&json!({"kind":"timeline.trim","commandId":id,"expectedRevision":revision,"sceneId":"scene","payload":{"payloadVersion":1,"elementId":"clip","duration":duration}})).unwrap()
}
fn assert_exhausted(value: Value) {
    assert_eq!(value["status"], "failed");
    assert_eq!(value["error"]["code"], "project-command-rejected");
    assert_eq!(value["error"]["detail"]["reason"], "revision-exhausted");
}
#[test]
fn serde_closes_revision_keys_and_safe_integer_domain() {
    assert!(
        serde_json::from_value::<ProjectRevision>(json!({"counter":MAX,"hash":"opaque"})).is_ok()
    );
    for revision in [
        json!({"counter":MAX+1,"hash":"opaque"}),
        json!({"counter":u64::MAX,"hash":"opaque"}),
        json!({"counter":0,"hash":"opaque","extra":true}),
    ] {
        assert!(serde_json::from_value::<ProjectRevision>(revision).is_err());
    }
}
#[tokio::test]
async fn programmatic_sdk_document_cannot_bypass_ingress_domain() {
    let engine = create_timeline_engine(InMemoryEngineOptions::default());
    let mut invalid = document(0);
    invalid.revision.counter = MAX + 1;
    let result = engine
        .open_session(SessionOpenOptions {
            document: invalid,
            user_providers: Default::default(),
        })
        .await;
    match result {
        Err(error) => assert_eq!(error.code, EngineErrorCode::SessionInvalid),
        Ok(_) => panic!("unsafe counter opened"),
    }
    assert!(engine.list_sessions().is_empty());
}
#[tokio::test]
async fn last_project_increment_replay_and_exhaustion_are_atomic() {
    let session = create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: document(MAX - 1),
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let _subscription = session.subscribe(Arc::new(move |event| sink.lock().unwrap().push(event)));
    let first = session
        .apply(metadata("last", MAX - 1, "last"))
        .await
        .unwrap();
    assert!(
        matches!(first, ProjectCommandResult::Applied { ref next_revision, .. } if next_revision.counter == MAX)
    );
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(
            session
                .apply(metadata("last", MAX - 1, "last"))
                .await
                .unwrap()
        )
        .unwrap(),
        serde_json::to_value(first).unwrap()
    );
    assert_exhausted(
        serde_json::to_value(
            session
                .apply(metadata("overflow", MAX, "overflow"))
                .await
                .unwrap(),
        )
        .unwrap(),
    );
    assert_exhausted(
        serde_json::to_value(
            session
                .execute_edit(trim("trim-overflow", MAX, 120_000))
                .await
                .unwrap(),
        )
        .unwrap(),
    );
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );
    assert_eq!(events.lock().unwrap().len(), 1);
}
#[tokio::test]
async fn edit_boundary_preserves_retryable_history_and_replay() {
    let session = create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: document(MAX - 1),
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    let command = trim("last-edit", MAX - 1, 120_000);
    let first = session.execute_edit(command.clone()).await.unwrap();
    assert!(
        matches!(first, TimelineEditResult::Applied { ref next_revision, .. } if next_revision.counter == MAX)
    );
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(session.execute_edit(command).await.unwrap()).unwrap(),
        serde_json::to_value(first).unwrap()
    );
    for _ in 0..2 {
        assert_exhausted(serde_json::to_value(session.undo_edit().await.unwrap()).unwrap());
    }
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );
}
#[tokio::test]
async fn semantic_noop_at_maximum_does_not_emit_or_increment() {
    let mut canonical = serde_json::to_value(document(MAX)).unwrap();
    canonical["scenes"][0]["payload"]["tracks"]["main"]["elements"][0]["duration"] = json!(120000);
    canonical["scenes"][0]["payload"]["tracks"]["main"]["elements"][0]["retime"] =
        json!({"rate":2});
    let session = create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: serde_json::from_value(canonical).unwrap(),
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let _subscription = session.subscribe(Arc::new(move |event| sink.lock().unwrap().push(event)));
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    let noop = parse_timeline_edit_command(&json!({"kind":"timeline.edit-retime","commandId":"noop","expectedRevision":MAX,"sceneId":"scene","payload":{"payloadVersion":1,"sourceTrackId":"main","elementId":"clip","action":"set-constant","rate":2}})).unwrap();
    assert!(matches!(
        session.execute_edit(noop).await.unwrap(),
        TimelineEditResult::Unchanged { .. }
    ));
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );
    assert!(events.lock().unwrap().is_empty());
}
