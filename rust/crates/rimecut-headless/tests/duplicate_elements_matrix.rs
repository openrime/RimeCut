//! Public native SDK duplicate acceptance, sharing fixed whole-document oracles with WASM.
use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, HeadlessSession,
    InMemoryEngineOptions, ProjectDocument, SessionOpenOptions, TimelineEditCommand,
    TimelineEditResult,
};
use serde_json::{json, Value};
use std::sync::Arc;

fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/duplicate-elements-matrix.json"
    )))
    .expect("independent duplicate matrix JSON")
}

async fn open(document: &Value) -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: serde_json::from_value::<ProjectDocument>(document.clone())
                .expect("complete duplicate document ingress"),
            user_providers: Default::default(),
        })
        .await
        .expect("production timeline engine")
}

async fn snapshot(session: &Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(session.snapshot().await.expect("snapshot")).expect("snapshot JSON")
}

fn without_revision(mut document: Value) -> Value {
    document
        .as_object_mut()
        .expect("document object")
        .remove("revision");
    document
}

fn canonical(value: &Value) -> String {
    rimecut_timeline::payload::canonical_json_string(value)
}

fn equal(actual: &Value, expected: &Value, context: &str) {
    assert_eq!(canonical(actual), canonical(expected), "{context}");
}

fn command(
    payload: &Value,
    id: &str,
    revision: u64,
    scene_id: &str,
) -> Option<TimelineEditCommand> {
    parse_timeline_edit_command(&json!({
        "kind": "timeline.duplicate",
        "commandId": id,
        "expectedRevision": revision,
        "sceneId": scene_id,
        "payload": payload,
    }))
}

#[tokio::test]
async fn public_duplicate_matrix_matches_11_independent_whole_documents_and_exports_strict_wasm_evidence(
) {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().expect("matrix cases");
    assert_eq!(cases.len(), 11);
    let mut names = std::collections::BTreeSet::new();
    let mut evidence = Vec::new();

    for (index, case) in cases.iter().enumerate() {
        let name = case["name"].as_str().expect("case name");
        assert!(names.insert(name), "unique case identity");
        let session = open(&case["inputDocument"]).await;
        let before = snapshot(&session).await;
        equal(&before, &case["inputDocument"], &format!("{name}: ingress"));
        let edit = command(
            &case["payload"],
            &format!("duplicate-matrix-{index}"),
            before["revision"]["counter"].as_u64().expect("revision"),
            case["sceneId"].as_str().expect("scene id"),
        );
        assert_eq!(
            edit.is_some(),
            case["parserAccepts"].as_bool().unwrap(),
            "{name}: public parser"
        );

        let Some(edit) = edit.clone() else {
            assert_eq!(case["status"], "failed", "{name}: rejected parser status");
            equal(
                &snapshot(&session).await,
                &before,
                &format!("{name}: parser rejects without mutation"),
            );
            evidence.push(json!({"name": name, "parserAccepts": false, "applied": before}));
            session
                .dispose()
                .await
                .expect("dispose parser rejection session");
            continue;
        };
        let result = serde_json::to_value(
            session
                .execute_edit(edit.clone())
                .await
                .expect("edit transport"),
        )
        .expect("result JSON");
        assert_eq!(result["status"], case["status"], "{name}: {result}");
        let applied = snapshot(&session).await;
        let changed = case["status"] == "applied";
        equal(
            &without_revision(applied.clone()),
            &without_revision(case["expectedDocument"].clone()),
            &format!("{name}: fixed independent whole document"),
        );
        assert_eq!(
            applied["revision"]["counter"].as_u64().unwrap(),
            before["revision"]["counter"].as_u64().unwrap() + u64::from(changed),
            "{name}: revision"
        );
        if !changed {
            equal(&applied, &before, &format!("{name}: atomic rejection"));
        }

        let cached =
            serde_json::to_value(session.execute_edit(edit).await.expect("replay transport"))
                .expect("cached result JSON");
        equal(
            &cached,
            &result,
            &format!("{name}: stable command identity"),
        );
        equal(
            &snapshot(&session).await,
            &applied,
            &format!("{name}: replay snapshot"),
        );

        let mut entry =
            json!({"name": name, "result": result, "cached": cached, "applied": applied});
        if changed {
            let undo_result =
                serde_json::to_value(session.undo_edit().await.expect("undo")).unwrap();
            assert_eq!(undo_result["status"], "applied", "{name}: undo");
            let undone = snapshot(&session).await;
            equal(
                &without_revision(undone.clone()),
                &without_revision(before.clone()),
                &format!("{name}: full undo"),
            );
            let redo_result =
                serde_json::to_value(session.redo_edit().await.expect("redo")).unwrap();
            assert_eq!(redo_result["status"], "applied", "{name}: redo");
            let redone = snapshot(&session).await;
            equal(
                &without_revision(redone.clone()),
                &without_revision(applied.clone()),
                &format!("{name}: full redo"),
            );
            entry["undoResult"] = undo_result;
            entry["undone"] = undone;
            entry["redoResult"] = redo_result;
            entry["redone"] = redone;
        }
        let reopened = open(&applied).await;
        equal(
            &snapshot(&reopened).await,
            &applied,
            &format!("{name}: reopen"),
        );
        reopened.dispose().await.expect("dispose reopened");
        evidence.push(entry);
        session.dispose().await.expect("dispose session");
    }

    if let Some(path) = std::env::var_os("RIMECUT_DUPLICATE_NATIVE_MATRIX") {
        std::fs::write(path, serde_json::to_vec_pretty(&evidence).unwrap())
            .expect("write strict duplicate native evidence");
    }
}

#[test]
fn public_duplicate_parser_rejects_unknown_and_missing_nested_fields() {
    let fixture = fixture();
    for case in fixture["cases"].as_array().unwrap() {
        if case["parserAccepts"] == false {
            assert!(
                command(&case["payload"], "invalid", 0, "scene-main").is_none(),
                "{}",
                case["name"]
            );
        }
    }
}

fn case_by_name<'a>(fixture: &'a Value, name: &str) -> &'a Value {
    fixture["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("missing case {name}"))
}

#[tokio::test]
async fn duplicate_rejections_are_retryable_same_id_and_success_cache_rejects_conflicts_and_stale_revisions(
) {
    let fixture = fixture();
    let failed = case_by_name(&fixture, "late-missing-source-element-is-atomic");
    let successful = case_by_name(&fixture, "wrapped-payload-retains-outer-envelope");
    let session = open(&failed["inputDocument"]).await;
    let before = snapshot(&session).await;
    let command_id = "retry-identical-command-id";
    let rejected = session
        .execute_edit(
            command(&failed["payload"], command_id, 0, "scene-main")
                .expect("late missing payload parses"),
        )
        .await
        .expect("rejection transport");
    assert!(matches!(rejected, TimelineEditResult::Failed { .. }));
    equal(
        &snapshot(&session).await,
        &before,
        "rejected duplicate stays atomic",
    );
    let retried = session
        .execute_edit(
            command(&successful["payload"], command_id, 0, "scene-main")
                .expect("valid retry payload parses"),
        )
        .await
        .expect("retry transport");
    assert!(
        matches!(retried, TimelineEditResult::Applied { .. }),
        "failed result is not cached"
    );
    let applied = snapshot(&session).await;

    let mut conflicting_payload = successful["payload"].clone();
    conflicting_payload["tracks"][0]["newTrackId"] = json!("different-copy-track");
    let conflict = session
        .execute_edit(
            command(&conflicting_payload, command_id, 1, "scene-main")
                .expect("conflicting duplicate payload parses"),
        )
        .await
        .expect("conflict transport");
    assert!(
        matches!(conflict, TimelineEditResult::Failed { .. }),
        "same id differing payload conflicts"
    );
    equal(
        &snapshot(&session).await,
        &applied,
        "conflict never changes document",
    );

    let stale = session
        .execute_edit(
            command(&successful["payload"], "stale-duplicate", 0, "scene-main")
                .expect("stale payload parses"),
        )
        .await
        .expect("stale transport");
    assert!(
        matches!(stale, TimelineEditResult::Failed { .. }),
        "stale revision rejects"
    );
    equal(
        &snapshot(&session).await,
        &applied,
        "stale revision remains atomic",
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn late_duplicate_batch_failure_is_atomic_and_creates_no_history() {
    let fixture = fixture();
    let successful = case_by_name(&fixture, "wrapped-payload-retains-outer-envelope");
    let failed = case_by_name(&fixture, "late-missing-source-element-is-atomic");
    let session = open(&fixture["seed"]).await;
    let before = snapshot(&session).await;
    let batch = parse_timeline_edit_command(&json!({
        "kind": "timeline.batch",
        "commandId": "duplicate-late-batch",
        "expectedRevision": 0,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "operations": [
                {"kind": "timeline.duplicate", "payload": successful["payload"]},
                {"kind": "timeline.duplicate", "payload": failed["payload"]}
            ]
        }
    }))
    .expect("late duplicate batch parses");
    let result = session.execute_edit(batch).await.expect("batch transport");
    assert!(matches!(result, TimelineEditResult::Failed { .. }));
    equal(
        &snapshot(&session).await,
        &before,
        "late duplicate failure rolls every operation back",
    );
    let undo = session.undo_edit().await.expect("undo transport");
    assert!(
        matches!(undo, TimelineEditResult::Failed { .. }),
        "failed batch creates no history entry"
    );
    equal(
        &snapshot(&session).await,
        &before,
        "failed batch undo remains unchanged",
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn duplicate_is_one_history_unit_with_undo_and_redo_for_all_new_tracks() {
    let fixture = fixture();
    let rich = case_by_name(&fixture, "rich-all-track-types-reverse-request-order");
    let session = open(&rich["inputDocument"]).await;
    let before = snapshot(&session).await;
    let result = session
        .execute_edit(
            command(&rich["payload"], "rich-history", 0, "scene-main")
                .expect("rich payload parses"),
        )
        .await
        .expect("rich transport");
    let TimelineEditResult::Applied {
        history: Some(history),
        ..
    } = result
    else {
        panic!("rich duplicate must apply with recorded history");
    };
    assert_eq!(history.undo_depth, 1);
    assert_eq!(history.redo_depth, 0);
    let applied = snapshot(&session).await;
    assert_eq!(
        applied["scenes"][0]["payload"]["tracks"]["overlay"]
            .as_array()
            .unwrap()
            .len(),
        7
    );
    assert_eq!(
        applied["scenes"][0]["payload"]["tracks"]["audio"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(matches!(
        session.undo_edit().await.expect("undo"),
        TimelineEditResult::Applied { .. }
    ));
    equal(
        &without_revision(snapshot(&session).await),
        &without_revision(before.clone()),
        "one undo removes every duplicate track",
    );
    assert!(matches!(
        session.redo_edit().await.expect("redo"),
        TimelineEditResult::Applied { .. }
    ));
    equal(
        &without_revision(snapshot(&session).await),
        &without_revision(applied),
        "one redo restores every duplicate track",
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn duplicate_auxiliary_scene_refreshes_linked_template_snapshot_and_history_restores_both_scenes(
) {
    let fixture = fixture();
    let mut document = fixture["seed"].clone();
    let auxiliary = document["scenes"][0].clone();
    document["scenes"][0]["sceneId"] = json!("scene-main");
    document["scenes"][0]["payload"]["id"] = json!("scene-main");
    document["scenes"][0]["payload"]["isMain"] = json!(true);
    document["scenes"][0]["payload"]["order"] = json!(0);
    let mut source = auxiliary;
    source["sceneId"] = json!("scene-b");
    source["payload"]["id"] = json!("scene-b");
    source["payload"]["isMain"] = json!(false);
    source["payload"]["order"] = json!(1);
    document["scenes"].as_array_mut().unwrap().push(source);
    document["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{
        "id": "linked-template",
        "type": "template-clip",
        "name": "Linked B",
        "templateId": "scene-b",
        "templateScene": document["scenes"][1]["payload"].clone(),
        "startTime": 0,
        "duration": 120000,
        "params": {"opacity": 1},
        "linkOpaque": true
    }]);
    let session = open(&document).await;
    let before = snapshot(&session).await;
    let payload = json!({
        "payloadVersion": 1,
        "tracks": [{
            "sourceTrackId": "source-text",
            "newTrackId": "scene-b-text-copy",
            "elements": [{"elementId": "text-rich", "newElementId": "scene-b-text-copy-element"}]
        }]
    });
    let result = session
        .execute_edit(
            command(&payload, "duplicate-template-sync", 0, "scene-b")
                .expect("auxiliary duplicate parses"),
        )
        .await
        .expect("auxiliary duplicate transport");
    assert!(matches!(
        result,
        TimelineEditResult::Applied {
            history: Some(_),
            ..
        }
    ));
    let applied = snapshot(&session).await;
    let source_payload = applied["scenes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|scene| scene["sceneId"] == "scene-b")
        .unwrap()["payload"]
        .clone();
    let linked_snapshot =
        &applied["scenes"][0]["payload"]["tracks"]["main"]["elements"][0]["templateScene"];
    equal(
        linked_snapshot,
        &source_payload,
        "linked main-scene template snapshot refreshes from duplicated auxiliary scene",
    );
    assert!(matches!(
        session.undo_edit().await.expect("undo"),
        TimelineEditResult::Applied { .. }
    ));
    equal(
        &without_revision(snapshot(&session).await),
        &without_revision(before.clone()),
        "undo restores auxiliary source and linked snapshot",
    );
    assert!(matches!(
        session.redo_edit().await.expect("redo"),
        TimelineEditResult::Applied { .. }
    ));
    equal(
        &without_revision(snapshot(&session).await),
        &without_revision(applied),
        "redo restores auxiliary source and linked snapshot",
    );
    session.dispose().await.expect("dispose");
}
