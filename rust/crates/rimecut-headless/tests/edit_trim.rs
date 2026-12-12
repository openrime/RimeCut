//! Rust timeline.trim executor (Task 1.1).
//!
//! Exercises the full protocol path on the in-memory session with the
//! SDK-backed executor injected: draft dispatch to
//! `rimecut_timeline`'s pure trim, commit only on success, revision
//! semantics identical to `apply()`, structured failures leave the
//! document untouched. This is exactly the composition hosts use.

use rimecut_headless::{
    parse_timeline_edit_command, BoxedEditFuture, EditExecution, EngineErrorCode, HeadlessEngine,
    HeadlessSession, InMemoryEngineOptions, InMemoryHeadlessEngine, ProjectDocument,
    SessionOpenOptions, TimelineEditCommand, TimelineEditExecutor, TimelineEditResult,
};
use rimecut_timeline::execute_edit_pair;

/// Host-side executor impl bridging the SDK pair function to the
/// contract seam (the glue hosts inject).
struct SdkExecutor;

impl TimelineEditExecutor for SdkExecutor {
    fn execute<'a>(
        &'a self,
        document: &'a serde_json::Value,
        command: &'a TimelineEditCommand,
    ) -> BoxedEditFuture<'a> {
        Box::pin(async move {
            let command_value = serde_json::to_value(command).unwrap_or(serde_json::Value::Null);
            match execute_edit_pair(document, &command_value) {
                Ok((scene_id, scene_payload)) => EditExecution::Applied {
                    scene_id,
                    scene_payload,
                },
                Err((reason, detail)) => EditExecution::Rejected { reason, detail },
            }
        })
    }
}

fn scene_payload(element_id: &str) -> serde_json::Value {
    serde_json::json!({
        "id": "scene-main",
        "name": "main",
        "isMain": true,
        "order": 0,
        "tracks": {
            "overlay": [],
            "main": {
                "type": "video",
                "id": "track-video-1",
                "name": "Main",
                "hidden": false,
                "elements": [
                    {
                        "type": "video",
                        "id": element_id,
                        "name": "clip",
                        "startTime": 0,
                        "duration": 240_000,
                        "trimStart": 0,
                        "trimEnd": 0,
                        "params": {},
                        "mediaId": "m1",
                        "sourceDuration": 2_400_000
                    }
                ]
            },
            "audio": []
        },
        "bookmarks": [],
        "createdAt": "2026-10-13T00:00:00Z",
        "updatedAt": "2026-10-13T00:00:00Z"
    })
}

fn seed_document() -> ProjectDocument {
    serde_json::from_value(serde_json::json!({
        "projectId": "prj-trim",
        "schemaVersion": 2,
        "revision": { "counter": 3, "hash": "0".repeat(64) },
        "metadata": {
            "title": "Trim",
            "createdAtMs": 0,
            "updatedAtMs": 0,
            "host": { "platform": "test", "appVersion": "0.5.0" }
        },
        "providers": {},
        "timeline": {
            "durationMicroseconds": 4_000_000,
            "frameRateNumerator": 30,
            "frameRateDenominator": 1,
            "sampleRate": 48_000,
            "channels": 2
        },
        "scenes": [
            {
                "sceneId": "scene-main",
                "ownerFeatureId": "rimecut.timeline",
                "payloadSchemaVersion": 1,
                "payloadHash": "0".repeat(64),
                "payload": {
                    "sceneId": "scene-main",
                    "ownerFeatureId": "rimecut.timeline",
                    "payloadSchemaVersion": 1,
                    "payloadHash": "0".repeat(64),
                    "scenePayload": scene_payload("element-clip-a")
                }
            }
        ]
    }))
    .expect("seed document")
}

fn clip(id: &str, start_time: i64, duration: i64) -> serde_json::Value {
    let mut clip = scene_payload(id)["tracks"]["main"]["elements"][0].clone();
    clip["id"] = serde_json::json!(id);
    clip["name"] = serde_json::json!(id);
    clip["startTime"] = serde_json::json!(start_time);
    clip["duration"] = serde_json::json!(duration);
    clip
}

fn document_with_main_elements(elements: Vec<serde_json::Value>) -> serde_json::Value {
    let mut document = serde_json::to_value(seed_document()).expect("document");
    document["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"] =
        serde_json::Value::Array(elements);
    document
}

fn element_start(scene_payload: &serde_json::Value, id: &str) -> i64 {
    scene_payload["tracks"]["main"]["elements"]
        .as_array()
        .expect("main elements")
        .iter()
        .find(|element| element["id"].as_str() == Some(id))
        .unwrap_or_else(|| panic!("element {id}"))["startTime"]
        .as_i64()
        .expect("start time")
}

fn applied_scene_payload(outcome: rimecut_timeline::EditExecOutcome) -> serde_json::Value {
    match outcome {
        rimecut_timeline::EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        rimecut_timeline::EditExecOutcome::Rejected(rejection) => {
            panic!("expected applied, got {rejection:?}")
        }
        rimecut_timeline::EditExecOutcome::AppliedWithSettings { .. } => {
            panic!("unexpected settings outcome")
        }
    }
}

async fn open_session() -> std::sync::Arc<dyn HeadlessSession> {
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        edit_executor: Some(std::sync::Arc::new(SdkExecutor)),
        ..Default::default()
    });
    engine
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session")
}

fn trim_command(command_id: &str, revision: u64, duration: i64) -> TimelineEditCommand {
    parse_timeline_edit_command(&serde_json::json!({
        "kind": "timeline.trim",
        "commandId": command_id,
        "expectedRevision": revision,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "elementId": "element-clip-a",
            "duration": duration
        }
    }))
    .expect("trim command")
}

fn batch_command(command_id: &str, operations: serde_json::Value) -> TimelineEditCommand {
    parse_timeline_edit_command(&serde_json::json!({
        "kind": "timeline.batch",
        "commandId": command_id,
        "expectedRevision": 3,
        "sceneId": "scene-main",
        "payload": { "payloadVersion": 1, "operations": operations }
    }))
    .expect("batch command")
}

#[tokio::test]
async fn batch_applies_two_trim_operations_in_one_commit() {
    let session = open_session().await;
    let result = session
        .execute_edit(batch_command(
            "cmd-batch-trim",
            serde_json::json!([
                {
                    "kind": "timeline.trim",
                    "payload": {
                        "payloadVersion": 1,
                        "elementId": "element-clip-a",
                        "startTime": 12_000
                    }
                },
                {
                    "kind": "timeline.trim",
                    "payload": {
                        "payloadVersion": 1,
                        "elementId": "element-clip-a",
                        "duration": 180_000
                    }
                }
            ]),
        ))
        .await
        .expect("transport");
    match result {
        TimelineEditResult::Applied {
            command_id,
            next_revision,
            patch,
            document,
            ..
        } => {
            assert_eq!(command_id, "cmd-batch-trim");
            assert_eq!(next_revision.counter, 4, "one batch commit");
            assert_eq!(patch.ops.len(), 1, "one final scene payload patch");
            let element =
                &document.scenes[0].payload["scenePayload"]["tracks"]["main"]["elements"][0];
            assert_eq!(element["startTime"], serde_json::json!(12_000));
            assert_eq!(element["duration"], serde_json::json!(180_000));
        }
        TimelineEditResult::Failed { error, .. } => panic!("batch must apply, got {error:?}"),
        TimelineEditResult::Unchanged { .. } => panic!("legacy batch must apply"),
    }
    assert_eq!(
        session.snapshot().await.expect("snapshot").revision.counter,
        4,
        "batch increments revision once"
    );
}

#[tokio::test]
async fn invalid_second_batch_operation_leaves_session_unchanged() {
    let session = open_session().await;
    let before = serde_json::to_value(session.snapshot().await.expect("before snapshot"))
        .expect("before snapshot JSON");
    let result = session
        .execute_edit(batch_command(
            "cmd-batch-invalid",
            serde_json::json!([
                {
                    "kind": "timeline.trim",
                    "payload": {
                        "payloadVersion": 1,
                        "elementId": "element-clip-a",
                        "duration": 180_000
                    }
                },
                {
                    "kind": "timeline.trim",
                    "payload": {
                        "payloadVersion": 1,
                        "elementId": "element-missing",
                        "duration": 120_000
                    }
                }
            ]),
        ))
        .await
        .expect("transport");
    match result {
        TimelineEditResult::Failed { error, .. } => {
            assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected);
            assert!(error.message.contains("operation 1"));
        }
        TimelineEditResult::Applied { .. } => panic!("invalid batch must reject"),
        TimelineEditResult::Unchanged { .. } => panic!("invalid batch must reject"),
    }
    assert_eq!(
        serde_json::to_value(session.snapshot().await.expect("after snapshot"))
            .expect("after snapshot JSON"),
        before,
        "a rejected batch cannot commit its first operation"
    );
}

#[tokio::test]
async fn trim_applies_and_bumps_revision() {
    let session = open_session().await;
    let result = session
        .execute_edit(trim_command("cmd-t1", 3, 180_000))
        .await;
    let outcome = result.expect("transport");
    match outcome {
        TimelineEditResult::Applied {
            command_id,
            next_revision,
            patch,
            undo_token,
            document,
            ..
        } => {
            assert_eq!(command_id, "cmd-t1");
            assert_eq!(next_revision.counter, 4);
            assert!(!undo_token.is_empty(), "undo token must be issued");
            assert_eq!(patch.ops.len(), 1, "trim must publish its changed scene");
            // The committed document carries the trimmed duration.
            let element = document.scenes[0].payload["scenePayload"]["tracks"]["main"]["elements"]
                [0]["duration"]
                .as_i64()
                .expect("duration");
            assert_eq!(element, 180_000);
        }
        TimelineEditResult::Failed { error, .. } => {
            panic!("expected applied, got {error:?}")
        }
        TimelineEditResult::Unchanged { .. } => panic!("legacy trim must apply"),
    }
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(snapshot.revision.counter, 4);
}

#[tokio::test]
async fn stale_revision_rejects_without_mutation() {
    let session = open_session().await;
    let result = session
        .execute_edit(trim_command("cmd-t2", 99, 180_000))
        .await;
    let outcome = result.expect("transport");
    match outcome {
        TimelineEditResult::Failed { error, .. } => {
            assert_eq!(error.code, EngineErrorCode::ProjectRevisionStale);
        }
        TimelineEditResult::Applied { .. } => panic!("stale must reject"),
        TimelineEditResult::Unchanged { .. } => panic!("stale trim must reject"),
    }
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(snapshot.revision.counter, 3);
}

#[tokio::test]
async fn missing_element_rejects_without_mutation() {
    let session = open_session().await;
    let command = parse_timeline_edit_command(&serde_json::json!({
        "kind": "timeline.trim",
        "commandId": "cmd-t3",
        "expectedRevision": 3,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "elementId": "element-missing",
            "duration": 180_000
        }
    }))
    .expect("trim command");
    let result = session.execute_edit(command).await;
    let outcome = result.expect("transport");
    match outcome {
        TimelineEditResult::Failed { error, .. } => {
            assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected);
            assert!(
                error.message.contains("element-missing"),
                "failure names the missing element: {}",
                error.message
            );
        }
        TimelineEditResult::Applied { .. } => panic!("missing element must reject"),
        TimelineEditResult::Unchanged { .. } => panic!("missing element must reject"),
    }
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(snapshot.revision.counter, 3);
}

#[tokio::test]
async fn replaying_applied_edit_returns_cached_result() {
    let session = open_session().await;
    let first = session
        .execute_edit(trim_command("cmd-t4", 3, 180_000))
        .await
        .expect("transport");
    assert!(matches!(first, TimelineEditResult::Applied { .. }));
    let replay = session
        .execute_edit(trim_command("cmd-t4", 3, 180_000))
        .await
        .expect("transport");
    match replay {
        TimelineEditResult::Applied { next_revision, .. } => {
            assert_eq!(next_revision.counter, 4, "replay must not bump");
        }
        TimelineEditResult::Failed { error, .. } => {
            panic!("replay must be applied, got {error:?}")
        }
        TimelineEditResult::Unchanged { .. } => {
            panic!("legacy replay must return its applied acknowledgement")
        }
    }
}

#[tokio::test]
async fn sdk_pair_reports_unknown_element() {
    let mut document = serde_json::to_value(seed_document()).expect("document");
    let outcome = rimecut_timeline::execute_edit_on_document(
        &mut document,
        &serde_json::json!({
            "kind": "timeline.trim",
            "commandId": "cmd-x",
            "expectedRevision": 3,
            "sceneId": "scene-main",
            "payload": {
                "payloadVersion": 1,
                "elementId": "nope",
                "duration": 1
            }
        }),
    );
    match outcome {
        rimecut_timeline::EditExecOutcome::Rejected(rejection) => {
            assert_eq!(rejection.reason, "element-not-found");
        }
        rimecut_timeline::EditExecOutcome::Applied { .. } => {
            panic!("unknown element must reject")
        }
        rimecut_timeline::EditExecOutcome::AppliedWithSettings { .. } => {
            panic!("unexpected settings outcome")
        }
    }
}

#[test]
fn source_qualified_trim_does_not_edit_a_same_id_on_another_track() {
    let mut document = serde_json::to_value(seed_document()).expect("document");
    let scene = &mut document["scenes"][0]["payload"]["scenePayload"];
    let mut overlay = scene["tracks"]["main"].clone();
    overlay["id"] = serde_json::json!("overlay");
    overlay["elements"][0]["duration"] = serde_json::json!(480_000);
    scene["tracks"]["overlay"] = serde_json::json!([overlay]);
    let original = document.clone();
    let command = serde_json::json!({"kind":"timeline.trim","sceneId":"scene-main","commandId":"qualified-trim","expectedRevision":3,"payload":{"payloadVersion":1,"elementId":"element-clip-a","sourceTrackId":"track-video-1","duration":120_000}});
    let (scene_id, actual) = execute_edit_pair(&document, &command).expect("qualified trim");
    assert_eq!(scene_id, "scene-main");
    let mut expected = original["scenes"][0]["payload"]["scenePayload"].clone();
    expected["tracks"]["main"]["elements"][0]["duration"] = serde_json::json!(120_000);
    assert_eq!(actual, expected);
    assert_eq!(document, original);
    let mut missing = command;
    missing["payload"]["sourceTrackId"] = serde_json::json!("missing");
    let (reason, _) = execute_edit_pair(&document, &missing).expect_err("missing track rejects");
    assert_eq!(reason, "element-not-found");
    assert_eq!(document, original);
}

#[test]
fn semantic_timing_update_clips_dependencies_without_reencoding_other_fields() {
    let mut document = serde_json::to_value(seed_document()).expect("document");
    let scene = &mut document["scenes"][0]["payload"]["scenePayload"];
    let target = &mut scene["tracks"]["main"]["elements"][0];
    target["opaque"] = serde_json::json!({"keep":[true,1]});
    target["animations"] = serde_json::json!({"opacity":{"keys":[{"id":"first","time":0,"value":0,"segmentToNext":"linear"},{"id":"late","time":240000,"value":1}],"opaque":true}});
    let command = serde_json::json!({"kind":"timeline.edit-element","commandId":"timing-edit","sceneId":"scene-main","expectedRevision":3,"payload":{"payloadVersion":1,"sourceTrackId":"track-video-1","elementId":"element-clip-a","action":"set-timing","duration":120000}});
    let before = document.clone();
    let (_, output) = execute_edit_pair(&document, &command).expect("semantic timing");
    let target = &output["tracks"]["main"]["elements"][0];
    assert_eq!(target["duration"], serde_json::json!(120000));
    assert_eq!(target["trimEnd"], serde_json::json!(0));
    assert_eq!(target["opaque"], serde_json::json!({"keep":[true,1]}));
    assert_eq!(
        target["animations"]["opacity"]["keys"][1]["time"],
        serde_json::json!(120000)
    );
    assert_eq!(
        target["animations"]["opacity"]["keys"][1]["value"],
        serde_json::json!(0.5)
    );
    assert_eq!(document, before);
}

#[tokio::test]
async fn sdk_rejects_nested_batch_without_mutating_the_document() {
    let document = serde_json::to_value(seed_document()).expect("document");
    let outcome = rimecut_timeline::execute_edit_on_document(
        &document,
        &serde_json::json!({
            "kind": "timeline.batch",
            "commandId": "cmd-nested",
            "expectedRevision": 3,
            "sceneId": "scene-main",
            "payload": {
                "payloadVersion": 1,
                "operations": [{
                    "kind": "timeline.batch",
                    "payload": { "payloadVersion": 1, "operations": [] }
                }]
            }
        }),
    );
    match outcome {
        rimecut_timeline::EditExecOutcome::Rejected(rejection) => {
            assert_eq!(rejection.reason, "kind-unsupported");
            assert!(rejection.detail.contains("nested"));
        }
        rimecut_timeline::EditExecOutcome::Applied { .. } => panic!("nested batch must reject"),
        rimecut_timeline::EditExecOutcome::AppliedWithSettings { .. } => {
            panic!("unexpected settings outcome")
        }
    }
    assert_eq!(
        document,
        serde_json::to_value(seed_document()).expect("seed document"),
        "executor must not mutate its caller document"
    );
}

#[test]
fn close_trim_ripples_only_later_elements_on_the_target_track() {
    let mut document = document_with_main_elements(vec![
        clip("target", 0, 240_000),
        clip("overlap", 200_000, 50_000),
        clip("boundary", 240_000, 100_000),
        clip("later", 480_000, 100_000),
    ]);
    document["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"] = serde_json::json!([{
        "type": "video",
        "id": "track-overlay-1",
        "name": "Overlay",
        "hidden": false,
        "elements": [clip("overlay-boundary", 240_000, 100_000)]
    }]);

    let scene_payload = applied_scene_payload(rimecut_timeline::execute_edit_on_document(
        &document,
        &serde_json::json!({
            "kind": "timeline.trim",
            "commandId": "cmd-close-ripple",
            "expectedRevision": 3,
            "sceneId": "scene-main",
            "payload": {
                "payloadVersion": 1,
                "elementId": "target",
                "duration": 180_000,
                "ripplePolicy": "close"
            }
        }),
    ));

    assert_eq!(element_start(&scene_payload, "target"), 0);
    assert_eq!(
        scene_payload["tracks"]["main"]["elements"][0]["duration"],
        serde_json::json!(180_000)
    );
    assert_eq!(element_start(&scene_payload, "overlap"), 200_000);
    assert_eq!(element_start(&scene_payload, "boundary"), 180_000);
    assert_eq!(element_start(&scene_payload, "later"), 420_000);
    assert_eq!(
        scene_payload["tracks"]["overlay"][0]["elements"][0]["startTime"],
        serde_json::json!(240_000),
        "a close ripple does not cross tracks"
    );
}

#[test]
fn absent_and_leave_trim_policy_preserve_later_element_positions() {
    for (label, ripple_policy) in [("absent", None), ("leave", Some("leave"))] {
        let document = document_with_main_elements(vec![
            clip("target", 0, 240_000),
            clip("boundary", 240_000, 100_000),
        ]);
        let mut command = serde_json::json!({
            "kind": "timeline.trim",
            "commandId": format!("cmd-{label}-ripple"),
            "expectedRevision": 3,
            "sceneId": "scene-main",
            "payload": {
                "payloadVersion": 1,
                "elementId": "target",
                "duration": 180_000
            }
        });
        if let Some(ripple_policy) = ripple_policy {
            command["payload"]["ripplePolicy"] = serde_json::json!(ripple_policy);
        }

        let scene_payload = applied_scene_payload(rimecut_timeline::execute_edit_on_document(
            &document, &command,
        ));
        assert_eq!(
            element_start(&scene_payload, "boundary"),
            240_000,
            "{label} must retain legacy leave behavior"
        );
    }
}

#[test]
fn invalid_trim_ripple_policy_rejects_before_draft_commit() {
    let document = document_with_main_elements(vec![
        clip("target", 0, 240_000),
        clip("boundary", 240_000, 100_000),
    ]);
    let before = document.clone();
    let outcome = rimecut_timeline::execute_edit_on_document(
        &document,
        &serde_json::json!({
            "kind": "timeline.trim",
            "commandId": "cmd-invalid-ripple",
            "expectedRevision": 3,
            "sceneId": "scene-main",
            "payload": {
                "payloadVersion": 1,
                "elementId": "target",
                "duration": 180_000,
                "ripplePolicy": "compress"
            }
        }),
    );
    match outcome {
        rimecut_timeline::EditExecOutcome::Rejected(rejection) => {
            assert_eq!(rejection.reason, "payload-invalid");
            assert!(rejection.detail.contains("ripplePolicy"));
        }
        rimecut_timeline::EditExecOutcome::Applied { .. } => {
            panic!("invalid ripple policy must reject")
        }
        rimecut_timeline::EditExecOutcome::AppliedWithSettings { .. } => {
            panic!("unexpected settings outcome")
        }
    }
    assert_eq!(document, before, "invalid policy cannot commit a draft");
}

#[test]
fn batch_close_trims_compose_against_the_draft() {
    let document = document_with_main_elements(vec![
        clip("first", 0, 240_000),
        clip("second", 240_000, 100_000),
        clip("third", 480_000, 100_000),
    ]);
    let scene_payload = applied_scene_payload(rimecut_timeline::execute_edit_on_document(
        &document,
        &serde_json::json!({
            "kind": "timeline.batch",
            "commandId": "cmd-batch-close-trims",
            "expectedRevision": 3,
            "sceneId": "scene-main",
            "payload": {
                "payloadVersion": 1,
                "operations": [
                    {
                        "kind": "timeline.trim",
                        "payload": {
                            "payloadVersion": 1,
                            "elementId": "first",
                            "duration": 180_000,
                            "ripplePolicy": "close"
                        }
                    },
                    {
                        "kind": "timeline.trim",
                        "payload": {
                            "payloadVersion": 1,
                            "elementId": "second",
                            "duration": 50_000,
                            "ripplePolicy": "close"
                        }
                    }
                ]
            }
        }),
    ));

    assert_eq!(element_start(&scene_payload, "second"), 180_000);
    assert_eq!(element_start(&scene_payload, "third"), 370_000);
}
