//! Public SDK/native lane for the independently frozen project transaction matrix.
use rimecut_headless::{
    create_timeline_engine, execute_project_transaction, parse_timeline_edit_command,
    HeadlessEngine, HeadlessSession, InMemoryEngineOptions, ProjectCommand, ProjectDocument,
    ProjectTransactionPayload, SessionOpenOptions,
};
use serde_json::{json, Value};
use std::sync::Arc;

fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/project-transaction-matrix.json"
    )))
    .unwrap()
}
async fn open(raw: Value) -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: serde_json::from_value(raw).expect("raw document ingress"),
            user_providers: Default::default(),
        })
        .await
        .expect("production timeline engine")
}
async fn snapshot(s: &Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(s.snapshot().await.unwrap()).unwrap()
}
fn no_revision(mut d: Value) -> Value {
    d.as_object_mut().unwrap().remove("revision");
    d
}
fn command(payload: Value, id: &str, revision: u64) -> ProjectCommand {
    // Exercise generic public wire construction, not private command helpers.
    serde_json::from_value(json!({"kind":"project.transaction","commandId":id,"expectedRevision":revision,"payload":payload})).unwrap()
}
async fn tx(s: &Arc<dyn HeadlessSession>, id: &str, operations: Value, history: &str) -> Value {
    let revision = s.snapshot().await.unwrap().revision.counter;
    serde_json::to_value(
        s.apply(command(
            json!({"payloadVersion":1,"history":history,"operations":operations}),
            id,
            revision,
        ))
        .await
        .unwrap(),
    )
    .unwrap()
}
async fn undo(s: &Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(s.undo_edit().await.unwrap()).unwrap()
}
async fn redo(s: &Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(s.redo_edit().await.unwrap()).unwrap()
}
fn assert_applied(result: &Value) {
    assert_eq!(result["status"], "applied", "{result}");
}

#[tokio::test]
async fn public_apply_matches_24_independent_whole_documents_and_exports_strict_wasm_evidence() {
    let f = fixture();
    let cases = f["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 24);
    let mut names = std::collections::HashSet::new();
    let mut evidence = Vec::new();
    for (index, c) in cases.iter().enumerate() {
        let name = c["name"].as_str().unwrap();
        assert!(names.insert(name));
        let s = open(c["inputDocument"].clone()).await;
        let before = snapshot(&s).await;
        assert_eq!(before, c["inputDocument"], "{name}: ingress");
        let parsed = serde_json::from_value::<ProjectTransactionPayload>(c["payload"].clone());
        assert_eq!(
            parsed.is_ok(),
            c["parserAccepts"].as_bool().unwrap(),
            "{name}: typed payload"
        );
        let delta = if let Ok(payload) = parsed {
            let execution = serde_json::to_value(execute_project_transaction(
                serde_json::from_value(before.clone()).unwrap(),
                &payload,
            ))
            .unwrap();
            if let Some(delta) = execution.get("Ok").and_then(|out| out.get("delta")) {
                assert_eq!(delta, &c["expectedDelta"], "{name}: generated delta");
                Some(delta.clone())
            } else {
                None
            }
        } else {
            None
        };
        let command = command(
            c["payload"].clone(),
            &format!("matrix-{index}"),
            before["revision"]["counter"].as_u64().unwrap(),
        );
        let result = serde_json::to_value(s.apply(command.clone()).await.unwrap()).unwrap();
        assert_eq!(result["status"], c["status"], "{name}: {result}");
        if c["parserAccepts"] == true && !c["operationIndex"].is_null() {
            assert_eq!(
                result["error"]["detail"]["operationIndex"], c["operationIndex"],
                "{name}"
            );
        }
        let applied = snapshot(&s).await;
        assert_eq!(
            no_revision(applied.clone()),
            no_revision(c["expectedDocument"].clone()),
            "{name}: fixed full oracle"
        );
        let increment = if c["status"] == "applied" { 1 } else { 0 };
        assert_eq!(
            applied["revision"]["counter"].as_u64().unwrap(),
            before["revision"]["counter"].as_u64().unwrap() + increment,
            "{name}"
        );
        if increment == 0 {
            assert_eq!(applied, before, "{name}: atomic no commit");
        }
        let cached = serde_json::to_value(s.apply(command).await.unwrap()).unwrap();
        assert_eq!(cached, result, "{name}: replay identity");
        assert_eq!(snapshot(&s).await, applied);
        let mut entry = json!({"name":name,"result":result,"cached":cached,"applied":applied});
        if let Some(delta) = delta {
            entry["delta"] = delta;
        }
        if c["status"] == "applied" && c["payload"]["history"] == "record" {
            let token = format!("undo-matrix-{index}");
            assert_eq!(result["undoToken"], token);
            assert_eq!(result["history"]["undoToken"], token);
            assert_eq!(result["history"]["undoDepth"], 1);
            assert_eq!(result["history"]["redoDepth"], 0);
            let undo_result = undo(&s).await;
            assert_applied(&undo_result);
            let undone = snapshot(&s).await;
            assert_eq!(
                no_revision(undone.clone()),
                no_revision(before.clone()),
                "{name}: undo"
            );
            let redo_result = redo(&s).await;
            assert_applied(&redo_result);
            let redone = snapshot(&s).await;
            assert_eq!(
                no_revision(redone.clone()),
                no_revision(applied.clone()),
                "{name}: redo"
            );
            assert_eq!(
                redone["revision"]["counter"].as_u64().unwrap(),
                before["revision"]["counter"].as_u64().unwrap() + 3
            );
            entry["undoResult"] = undo_result;
            entry["undone"] = undone;
            entry["redoResult"] = redo_result;
            entry["redone"] = redone;
        }
        let reopened = open(applied.clone()).await;
        assert_eq!(snapshot(&reopened).await, applied);
        reopened.dispose().await.unwrap();
        evidence.push(entry);
        s.dispose().await.unwrap();
    }
    if let Some(path) = std::env::var_os("RIMECUT_PROJECT_TRANSACTION_NATIVE_MATRIX") {
        std::fs::write(path, serde_json::to_vec_pretty(&evidence).unwrap()).unwrap();
    }
}

#[test]
fn nine_public_operation_serializers_are_strict_and_preserve_raw_document_envelopes() {
    let f = fixture();
    let mut representatives = std::collections::BTreeMap::new();
    for c in f["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["parserAccepts"] == true)
    {
        let document: ProjectDocument = serde_json::from_value(c["inputDocument"].clone()).unwrap();
        assert_eq!(serde_json::to_value(document).unwrap(), c["inputDocument"]);
        for op in c["payload"]["operations"].as_array().unwrap() {
            representatives.insert(op["op"].as_str().unwrap(), op.clone());
        }
    }
    assert_eq!(representatives.len(), 9);
    for op in representatives.values() {
        let payload = json!({"payloadVersion":1,"history":"record","operations":[op]});
        let typed: ProjectTransactionPayload = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(serde_json::to_value(typed).unwrap(), payload);
        let mut invalid = payload.clone();
        invalid["changes"] = json!([]);
        assert!(serde_json::from_value::<ProjectTransactionPayload>(invalid).is_err());
        let mut invalid = payload;
        invalid["operations"][0]["patch"] = json!([]);
        assert!(serde_json::from_value::<ProjectTransactionPayload>(invalid).is_err());
    }
}

#[tokio::test]
async fn mixed_real_timeline_settings_and_remove_replay_prior_deleted_scene_history_in_order() {
    let s = open(fixture()["seed"].clone()).await;
    let seed = snapshot(&s).await;
    let edit=parse_timeline_edit_command(&json!({"kind":"timeline.trim","commandId":"trim-B","expectedRevision":0,"sceneId":"B","payload":{"payloadVersion":1,"elementId":"video-B","duration":60000}})).unwrap();
    let trim = serde_json::to_value(s.execute_edit(edit).await.unwrap()).unwrap();
    assert_applied(&trim);
    assert_eq!(trim["history"]["undoToken"], "undo-trim-B");
    assert_eq!(trim["history"]["undoDepth"], 1);
    let after_trim = snapshot(&s).await;
    assert_applied(
        &tx(
            &s,
            "settings",
            json!([{"op":"project.update-settings","updates":{"frameRateNumerator":24}}]),
            "record",
        )
        .await,
    );
    let after_settings = snapshot(&s).await;
    assert_applied(
        &tx(
            &s,
            "remove",
            json!([{"op":"scene.remove","sceneIds":["B"]}]),
            "record",
        )
        .await,
    );
    let after_remove = snapshot(&s).await;
    for expected in [&after_settings, &after_trim, &seed] {
        assert_applied(&undo(&s).await);
        assert_eq!(
            no_revision(snapshot(&s).await),
            no_revision(expected.clone())
        );
    }
    for expected in [&after_trim, &after_settings, &after_remove] {
        assert_applied(&redo(&s).await);
        assert_eq!(
            no_revision(snapshot(&s).await),
            no_revision(expected.clone())
        );
    }
    assert_eq!(snapshot(&s).await["revision"]["counter"], 9);
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn later_navigation_and_host_timestamp_survive_replay_and_business_forks_redo() {
    let s = open(fixture()["seed"].clone()).await;
    assert_applied(
        &tx(
            &s,
            "title",
            json!([{"op":"project.update-metadata","updates":{"title":"After","updatedAtMs":1}}]),
            "record",
        )
        .await,
    );
    assert_applied(&tx(&s,"later-navigation",json!([{"op":"scene.set-current","sceneId":"B"},{"op":"project.update-metadata","updates":{"updatedAtMs":2}}]),"none").await);
    assert_applied(&undo(&s).await);
    let d = snapshot(&s).await;
    assert_eq!(d["currentSceneId"], "B");
    assert_eq!(d["metadata"]["title"], "Before");
    assert_eq!(d["metadata"]["updatedAtMs"], 2);
    assert_applied(
        &tx(
            &s,
            "navigate-with-redo",
            json!([{"op":"scene.set-current","sceneId":"A"}]),
            "none",
        )
        .await,
    );
    assert_applied(&redo(&s).await);
    let d = snapshot(&s).await;
    assert_eq!(d["currentSceneId"], "A");
    assert_eq!(d["metadata"]["title"], "After");
    assert_eq!(d["metadata"]["updatedAtMs"], 2);
    assert_applied(
        &tx(
            &s,
            "remove",
            json!([{"op":"scene.remove","sceneIds":["B"]}]),
            "record",
        )
        .await,
    );
    assert_applied(&undo(&s).await);
    assert_applied(
        &tx(
            &s,
            "select-restored",
            json!([{"op":"scene.set-current","sceneId":"B"}]),
            "none",
        )
        .await,
    );
    assert_applied(&redo(&s).await);
    assert_eq!(snapshot(&s).await["currentSceneId"], "A");
    assert_applied(&undo(&s).await);
    assert_applied(
        &tx(
            &s,
            "business-fork",
            json!([{"op":"project.update-settings","updates":{"width":777}}]),
            "none",
        )
        .await,
    );
    assert_eq!(redo(&s).await["status"], "failed");
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn preimage_conflicts_are_retryable_and_recorded_transactions_reject_empty_groups() {
    let s = open(fixture()["seed"].clone()).await;
    assert_applied(
        &tx(
            &s,
            "record",
            json!([{"op":"project.update-metadata","updates":{"title":"After"}}]),
            "record",
        )
        .await,
    );
    assert_applied(
        &tx(
            &s,
            "conflict",
            json!([{"op":"project.update-metadata","updates":{"title":"Conflict"}}]),
            "none",
        )
        .await,
    );
    let before = snapshot(&s).await;
    assert_eq!(undo(&s).await["status"], "failed");
    assert_eq!(snapshot(&s).await, before);
    assert_applied(
        &tx(
            &s,
            "restore",
            json!([{"op":"project.update-metadata","updates":{"title":"After"}}]),
            "none",
        )
        .await,
    );
    assert_applied(&undo(&s).await);
    assert_eq!(snapshot(&s).await["metadata"]["title"], "Before");
    s.begin_edit_group("empty").await.unwrap();
    let grouped = snapshot(&s).await;
    assert_eq!(
        tx(
            &s,
            "group-record",
            json!([{"op":"scene.set-current","sceneId":"A"}]),
            "record"
        )
        .await["status"],
        "failed"
    );
    assert_eq!(snapshot(&s).await, grouped);
    s.end_edit_group().await.unwrap();
    assert_applied(&redo(&s).await);
    assert_eq!(snapshot(&s).await["metadata"]["title"], "After");
    s.dispose().await.unwrap();
}

#[tokio::test]
async fn unchanged_cache_conflicting_id_stale_revision_and_safe_maximum_are_atomic() {
    let mut seed = fixture()["seed"].clone();
    seed["revision"]["counter"] = json!(9_007_199_254_740_990u64);
    let s = open(seed).await;
    let command = command(
        json!({"payloadVersion":1,"history":"record","operations":[{"op":"scene.set-current","sceneId":"A"}]}),
        "noop",
        9_007_199_254_740_990,
    );
    let noop = serde_json::to_value(s.apply(command.clone()).await.unwrap()).unwrap();
    assert_eq!(noop["status"], "unchanged");
    assert_applied(
        &tx(
            &s,
            "last",
            json!([{"op":"project.update-metadata","updates":{"title":"Last"}}]),
            "record",
        )
        .await,
    );
    let before = snapshot(&s).await;
    assert_eq!(
        serde_json::to_value(s.apply(command.clone()).await.unwrap()).unwrap(),
        noop
    );
    let mut conflict = command.clone();
    conflict.payload["operations"][0]["sceneId"] = json!("B");
    assert_eq!(
        serde_json::to_value(s.apply(conflict).await.unwrap()).unwrap()["status"],
        "failed"
    );
    let mut stale = command;
    stale.command_id = "stale".into();
    assert_eq!(
        serde_json::to_value(s.apply(stale).await.unwrap()).unwrap()["status"],
        "failed"
    );
    assert_eq!(
        tx(
            &s,
            "overflow",
            json!([{"op":"project.update-metadata","updates":{"title":"Overflow"}}]),
            "record"
        )
        .await["status"],
        "failed"
    );
    assert_eq!(undo(&s).await["status"], "failed");
    assert_eq!(snapshot(&s).await, before);
    assert_eq!(
        tx(
            &s,
            "maximum-noop",
            json!([{"op":"scene.set-current","sceneId":"A"}]),
            "record"
        )
        .await["status"],
        "unchanged"
    );
    assert_eq!(snapshot(&s).await, before);
    s.dispose().await.unwrap();
}
