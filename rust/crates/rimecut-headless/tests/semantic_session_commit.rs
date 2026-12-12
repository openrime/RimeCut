use std::sync::{Arc, Mutex};

use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, EngineErrorCode, HeadlessEngine,
    HeadlessSession, InMemoryEngineOptions, ProjectDocument, SessionEvent, SessionOpenOptions,
    TimelineEditCommand, TimelineEditResult,
};
use serde_json::{json, Value};

fn seed_document() -> ProjectDocument {
    serde_json::from_value(json!({
        "projectId": "semantic-session", "schemaVersion": 2,
        "revision": {"counter": 0, "hash": "0".repeat(64)},
        "metadata": {"title": "Semantic session", "createdAtMs": 0, "updatedAtMs": 0,
            "host": {"platform": "test", "appVersion": "0.5.0"}},
        "providers": {},
        "timeline": {"durationMicroseconds": 2_000_000, "frameRateNumerator": 30,
            "frameRateDenominator": 1, "sampleRate": 48_000, "channels": 2},
        "scenes": [{"sceneId": "scene-main", "ownerFeatureId": "rimecut.timeline",
            "payloadSchemaVersion": 1, "payloadHash": "0".repeat(64),
            "payload": {"id": "scene-main", "name": "main", "isMain": true, "order": 0,
                "tracks": {"overlay": [], "audio": [], "main": {"id": "main",
                    "name": "Main", "type": "video", "hidden": false,
                    "elements": [{"id": "clip", "name": "clip", "type": "video",
                        "startTime": 0, "duration": 240_000, "trimStart": 0, "trimEnd": 0,
                        "params": {}, "mediaId": "media", "sourceDuration": 240_000}]}},
                "bookmarks": [], "createdAt": "2026-10-13T00:00:00Z",
                "updatedAt": "2026-10-13T00:00:00Z"}}]
    }))
    .expect("seed document")
}

async fn open_session() -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session")
}

fn retime(id: &str, revision: u64, rate: f64) -> TimelineEditCommand {
    parse_timeline_edit_command(&json!({
        "kind": "timeline.edit-retime", "commandId": id, "expectedRevision": revision,
        "sceneId": "scene-main", "payload": {"payloadVersion": 1, "sourceTrackId": "main",
            "elementId": "clip", "action": "set-constant", "rate": rate}
    }))
    .expect("valid retime command")
}

async fn execute(
    session: &Arc<dyn HeadlessSession>,
    command: TimelineEditCommand,
) -> TimelineEditResult {
    session.execute_edit(command).await.expect("edit transport")
}

fn wire(result: &TimelineEditResult) -> Value {
    serde_json::to_value(result).expect("result wire")
}

#[tokio::test]
async fn semantic_numeric_noop_keeps_original_integer_json_representation() {
    let mut document = seed_document();
    document.scenes[0].payload["tracks"]["main"]["elements"][0]["params"]["opacity"] = json!(1);
    let session = create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open integer baseline");
    let before = session.snapshot().await.expect("original snapshot");
    let command = parse_timeline_edit_command(&json!({
        "kind":"timeline.edit-animation","commandId":"same-number","expectedRevision":0,
        "sceneId":"scene-main","payload":{"payloadVersion":1,"sourceTrackId":"main",
            "elementId":"clip","action":"property-value","propertyPath":"opacity",
            "capturedTime":0,"value":1,"keyframeId":"unused",
            "descriptor":{"version":1,"target":{"kind":"element-param","elementType":"video","paramKey":"opacity"},
                "codec":"scalar-number-v1","value":{"type":"number","defaultValue":1,"step":0.01,"min":0,"max":1}}}
    })).expect("native property action");
    assert!(matches!(
        execute(&session, command).await,
        TimelineEditResult::Unchanged { .. }
    ));
    let after = session.snapshot().await.expect("unchanged snapshot");
    assert_eq!(after.revision, before.revision);
    assert_eq!(after.scenes[0].payload, before.scenes[0].payload);
    assert!(after.scenes[0].payload["tracks"]["main"]["elements"][0]["params"]["opacity"].is_i64());
}

#[tokio::test]
async fn semantic_noop_preserves_redo_group_and_events() {
    let session = open_session().await;
    assert!(matches!(
        execute(&session, retime("two", 0, 2.0)).await,
        TimelineEditResult::Applied { .. }
    ));
    assert!(matches!(
        execute(&session, retime("three", 1, 3.0)).await,
        TimelineEditResult::Applied { .. }
    ));
    assert!(matches!(
        session.undo_edit().await.expect("undo"),
        TimelineEditResult::Applied { .. }
    ));
    let before = session.snapshot().await.expect("snapshot");
    let events = Arc::new(Mutex::new(Vec::new()));
    let event_sink = events.clone();
    let _subscription = session.subscribe(Arc::new(move |event| {
        event_sink.lock().expect("events").push(event.clone());
    }));
    session
        .begin_edit_group("empty semantic gesture")
        .await
        .expect("begin");
    let unchanged = execute(&session, retime("same-two", 3, 2.0)).await;
    assert_eq!(
        wire(&unchanged),
        json!({"status": "unchanged", "commandId": "same-two",
        "revision": before.revision, "document": before,
        "history": {"undoDepth":1,"redoDepth":1,"undoToken":"undo-two","redoToken":"undo-three"}})
    );
    session.end_edit_group().await.expect("end");
    assert!(
        events.lock().expect("events").is_empty(),
        "no-op emits no patch"
    );
    assert_eq!(
        serde_json::to_value(session.snapshot().await.expect("snapshot")).unwrap(),
        serde_json::to_value(&before).unwrap()
    );
    assert!(
        matches!(
            session.redo_edit().await.expect("redo"),
            TimelineEditResult::Applied { .. }
        ),
        "empty group and no-op preserve redo"
    );

    session
        .begin_edit_group("retime gesture")
        .await
        .expect("begin");
    assert!(matches!(
        execute(&session, retime("four", 4, 4.0)).await,
        TimelineEditResult::Applied { .. }
    ));
    assert!(matches!(
        execute(&session, retime("same-four", 5, 4.0)).await,
        TimelineEditResult::Unchanged { .. }
    ));
    assert!(matches!(
        execute(&session, retime("five", 5, 5.0)).await,
        TimelineEditResult::Applied { .. }
    ));
    session.end_edit_group().await.expect("end");
    session.undo_edit().await.expect("undo group");
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(
        snapshot.timeline.duration_us, 666_667,
        "one undo restores the group start"
    );
}

#[tokio::test]
async fn semantic_duration_is_one_revision_patch_and_history_unit() {
    let session = open_session().await;
    let before = session.snapshot().await.expect("snapshot");
    let events = Arc::new(Mutex::new(Vec::new()));
    let event_sink = events.clone();
    let _subscription = session.subscribe(Arc::new(move |event| {
        if matches!(event, SessionEvent::ProjectPatched { .. }) {
            event_sink.lock().expect("events").push(event.clone());
        }
    }));
    let result = execute(&session, retime("retime", 0, 2.0)).await;
    let TimelineEditResult::Applied {
        document,
        next_revision,
        patch,
        ..
    } = result
    else {
        panic!("changed retime must apply");
    };
    assert_eq!(next_revision.counter, 1);
    assert_eq!(document.timeline.duration_us, 1_000_000);
    let ops = serde_json::to_value(patch).expect("patch");
    assert!(ops["ops"]
        .as_array()
        .unwrap()
        .iter()
        .any(|op| op["path"] == "/timeline/durationMicroseconds" && op["value"] == 1_000_000));
    assert_eq!(events.lock().expect("events").len(), 1);
    session.undo_edit().await.expect("undo");
    let restored = session.snapshot().await.expect("snapshot");
    assert_eq!(restored.timeline.duration_us, before.timeline.duration_us);
    assert_eq!(restored.scenes[0].payload, before.scenes[0].payload);
    session.redo_edit().await.expect("redo");
    let redone = session.snapshot().await.expect("snapshot");
    assert_eq!(redone.timeline.duration_us, document.timeline.duration_us);
    assert_eq!(redone.scenes[0].payload, document.scenes[0].payload);
    assert_eq!(redone.revision.counter, 3);
}

#[tokio::test]
async fn unchanged_retry_is_cached_before_stale_guard_and_conflicting_ids_fail() {
    let session = open_session().await;
    execute(&session, retime("initial", 0, 2.0)).await;
    let original = execute(&session, retime("noop", 1, 2.0)).await;
    assert!(matches!(original, TimelineEditResult::Unchanged { .. }));
    execute(&session, retime("advance", 1, 3.0)).await;
    let replay = execute(&session, retime("noop", 0, 2.0)).await;
    assert_eq!(
        wire(&replay),
        wire(&original),
        "cached no-op survives later revisions"
    );
    let conflict = execute(&session, retime("noop", 0, 4.0)).await;
    assert!(matches!(conflict, TimelineEditResult::Failed { error, .. }
        if error.code == EngineErrorCode::ProjectCommandRejected));
    let stale = execute(&session, retime("fresh-stale", 1, 3.0)).await;
    assert!(matches!(stale, TimelineEditResult::Failed { error, .. }
        if error.code == EngineErrorCode::ProjectRevisionStale));
    assert_eq!(
        session.snapshot().await.expect("snapshot").revision.counter,
        2
    );
}

#[tokio::test]
async fn semantic_batch_noop_is_optimized_but_legacy_batch_still_commits() {
    let session = open_session().await;
    execute(&session, retime("initial", 0, 2.0)).await;
    let semantic = parse_timeline_edit_command(&json!({
        "kind": "timeline.batch", "commandId": "semantic-batch", "expectedRevision": 1,
        "sceneId": "scene-main", "payload": {"payloadVersion": 1, "operations": [{
            "kind": "timeline.edit-retime", "payload": {"payloadVersion": 1,
                "sourceTrackId": "main", "elementId": "clip", "action": "set-constant", "rate": 2}
        }]}
    }))
    .expect("semantic batch");
    assert!(matches!(
        execute(&session, semantic).await,
        TimelineEditResult::Unchanged { .. }
    ));
    let legacy = parse_timeline_edit_command(&json!({
        "kind": "timeline.batch", "commandId": "legacy-batch", "expectedRevision": 1,
        "sceneId": "scene-main", "payload": {"payloadVersion": 1, "operations": [{
            "kind": "timeline.set-params", "payload": {"payloadVersion": 1,
                "sourceTrackId": "main", "elementId": "clip", "params": {}}
        }]}
    }))
    .expect("legacy batch");
    assert!(matches!(
        execute(&session, legacy).await,
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(
        session.snapshot().await.expect("snapshot").revision.counter,
        2
    );
}

#[tokio::test]
async fn unrecorded_semantic_noop_does_not_fork_redo() {
    let session = open_session().await;
    execute(&session, retime("two", 0, 2.0)).await;
    execute(&session, retime("three", 1, 3.0)).await;
    session.undo_edit().await.expect("undo");
    let mut command = serde_json::to_value(retime("unrecorded", 3, 2.0)).unwrap();
    command["recordHistory"] = json!(false);
    let command = parse_timeline_edit_command(&command).expect("unrecorded command");
    assert!(matches!(
        execute(&session, command).await,
        TimelineEditResult::Unchanged { .. }
    ));
    assert!(matches!(
        session.redo_edit().await.expect("redo"),
        TimelineEditResult::Applied { .. }
    ));
}

// Exercise the production SDK first, then corrupt only its host-boundary delta.
// This verifies the session never publishes valid primary/related scene edits
// when a later project-settings field fails validation.
struct InvalidDurationAfterSdk;

impl rimecut_headless::TimelineEditExecutor for InvalidDurationAfterSdk {
    fn execute<'a>(
        &'a self,
        document: &'a Value,
        command: &'a TimelineEditCommand,
    ) -> rimecut_headless::BoxedEditFuture<'a> {
        Box::pin(async move {
            use rimecut_headless::{EditExecution, TimelineSdkExecutor};
            let outcome = TimelineSdkExecutor.execute(document, command).await;
            let (scene_id, scene_payload) = match outcome {
                EditExecution::Applied {
                    scene_id,
                    scene_payload,
                }
                | EditExecution::AppliedWithSettings {
                    scene_id,
                    scene_payload,
                    ..
                }
                | EditExecution::AppliedWithDocumentChanges {
                    scene_id,
                    scene_payload,
                    ..
                } => (scene_id, scene_payload),
                rejected @ EditExecution::Rejected { .. } => return rejected,
            };
            let mut related = document["scenes"][1]["payload"]["scenePayload"].clone();
            related["name"] = json!("must not leak");
            EditExecution::AppliedWithDocumentChanges {
                scene_id,
                scene_payload,
                related_scenes: vec![rimecut_timeline::ScenePayloadUpdate {
                    scene_id: "scene-other".into(),
                    scene_payload: related,
                }],
                project_settings: Some(json!({
                    "frameRateNumerator": 24, "durationMicroseconds": 9_007_199_254_740_992_u64,
                })),
            }
        })
    }
}

#[tokio::test]
async fn late_invalid_duration_keeps_primary_related_history_and_events_atomic() {
    let mut document = seed_document();
    let mut other = document.scenes[0].clone();
    other.scene_id = "scene-other".into();
    let mut related = other.payload.clone();
    related["id"] = json!("scene-other");
    related["isMain"] = json!(false);
    other.payload = json!({"scenePayload": related, "opaque": {"keep": true}});
    document.scenes.push(other);
    let before = serde_json::to_value(&document).expect("document wire");
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        edit_executor: Some(Arc::new(InvalidDurationAfterSdk)),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open session");
    let events = Arc::new(Mutex::new(Vec::new()));
    let event_sink = events.clone();
    let _subscription = session.subscribe(Arc::new(move |event| {
        event_sink.lock().expect("events").push(event);
    }));
    assert!(
        matches!(execute(&session, retime("invalid-duration", 0, 2.0)).await,
        TimelineEditResult::Failed { error, .. }
            if error.code == EngineErrorCode::ProjectCommandRejected)
    );
    assert_eq!(
        serde_json::to_value(session.snapshot().await.expect("snapshot")).unwrap(),
        before
    );
    assert!(events.lock().expect("events").is_empty());
    assert!(matches!(
        session.undo_edit().await.expect("undo"),
        TimelineEditResult::Failed { .. }
    ));
}
