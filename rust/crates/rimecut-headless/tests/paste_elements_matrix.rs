//! Public native SDK ordinary-element paste acceptance over fixed whole-document oracles.
use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, HeadlessSession,
    InMemoryEngineOptions, ProjectCommand, ProjectCommandKind, ProjectDocument, SessionOpenOptions,
    TimelineEditCommand, TimelineEditResult,
};
use serde_json::{json, Value};
use std::sync::Arc;

fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/paste-elements-matrix.json"
    )))
    .expect("paste matrix JSON")
}
async fn open(document: &Value) -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: serde_json::from_value::<ProjectDocument>(document.clone())
                .expect("document"),
            user_providers: Default::default(),
        })
        .await
        .expect("production timeline engine")
}
async fn snapshot(session: &Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(session.snapshot().await.expect("snapshot")).expect("snapshot JSON")
}
fn without_revision(mut value: Value) -> Value {
    value.as_object_mut().unwrap().remove("revision");
    value
}
fn canonical(value: &Value) -> String {
    rimecut_timeline::payload::canonical_json_string(value)
}
fn command(
    payload: &Value,
    id: &str,
    revision: u64,
    scene_id: &str,
) -> Option<TimelineEditCommand> {
    parse_timeline_edit_command(
        &json!({"kind":"timeline.paste","commandId":id,"expectedRevision":revision,"sceneId":scene_id,"payload":payload}),
    )
}

#[tokio::test]
async fn public_paste_matrix_matches_15_fixed_full_documents_and_exports_native_evidence() {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().expect("cases");
    assert_eq!(cases.len(), 15);
    let mut names = std::collections::BTreeSet::new();
    let mut evidence = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let name = case["name"].as_str().unwrap();
        assert!(names.insert(name), "unique case name");
        let session = open(&case["inputDocument"]).await;
        let before = snapshot(&session).await;
        let edit = command(
            &case["payload"],
            &format!("paste-matrix-{index}"),
            before["revision"]["counter"].as_u64().unwrap(),
            case["sceneId"].as_str().unwrap(),
        );
        assert_eq!(
            edit.is_some(),
            case["parserAccepts"].as_bool().unwrap(),
            "{name}: parser"
        );
        let Some(edit) = edit else {
            assert_eq!(case["status"], "failed");
            assert_eq!(snapshot(&session).await, before);
            evidence.push(json!({"name":name,"parserAccepts":false,"applied":before}));
            session.dispose().await.expect("dispose");
            continue;
        };
        let result =
            serde_json::to_value(session.execute_edit(edit.clone()).await.expect("execute"))
                .unwrap();
        assert_eq!(result["status"], case["status"], "{name}: status");
        let applied = snapshot(&session).await;
        assert_eq!(
            canonical(&without_revision(applied.clone())),
            canonical(&without_revision(case["expectedDocument"].clone())),
            "{name}: document"
        );
        let cached =
            serde_json::to_value(session.execute_edit(edit).await.expect("replay")).unwrap();
        assert_eq!(cached, result, "{name}: cached result");
        assert_eq!(snapshot(&session).await, applied, "{name}: replay snapshot");
        let mut entry = json!({"name":name,"result":result,"cached":cached,"applied":applied});
        if case["status"] == "applied" {
            entry["undoResult"] =
                serde_json::to_value(session.undo_edit().await.expect("undo")).unwrap();
            entry["undone"] = snapshot(&session).await;
            entry["redoResult"] =
                serde_json::to_value(session.redo_edit().await.expect("redo")).unwrap();
            entry["redone"] = snapshot(&session).await;
            assert_eq!(
                canonical(&without_revision(entry["undone"].clone())),
                canonical(&without_revision(before.clone())),
                "{name}: undo"
            );
            assert_eq!(
                canonical(&without_revision(entry["redone"].clone())),
                canonical(&without_revision(applied.clone())),
                "{name}: redo"
            );
        }
        evidence.push(entry);
        session.dispose().await.expect("dispose");
    }
    if let Some(path) = std::env::var_os("RIMECUT_PASTE_NATIVE_MATRIX") {
        std::fs::write(path, serde_json::to_vec_pretty(&evidence).unwrap())
            .expect("native evidence");
    }
}

fn case_by_name<'a>(fixture: &'a Value, name: &str) -> &'a Value {
    fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("missing case {name}"))
}

#[tokio::test]
async fn paste_late_batch_failure_is_atomic_and_creates_no_history() {
    let fixture = fixture();
    let valid = case_by_name(&fixture, "rich-all-types-and-identity");
    let failed = case_by_name(&fixture, "late-missing-media-is-atomic");
    let session = open(&valid["inputDocument"]).await;
    let before = snapshot(&session).await;
    let batch = parse_timeline_edit_command(&json!({
        "kind":"timeline.batch", "commandId":"paste-late-batch", "expectedRevision":0, "sceneId":"scene-main",
        "payload":{"payloadVersion":1,"operations":[
            {"kind":"timeline.paste","payload":valid["payload"]},
            {"kind":"timeline.paste","payload":failed["payload"]}
        ]}
    })).expect("paste batch parses");
    assert!(matches!(
        session.execute_edit(batch).await.unwrap(),
        rimecut_headless::TimelineEditResult::Failed { .. }
    ));
    let after = snapshot(&session).await;
    assert_eq!(canonical(&after), canonical(&before));
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        rimecut_headless::TimelineEditResult::Failed { .. }
    ));
    assert_eq!(canonical(&snapshot(&session).await), canonical(&before));
    assert_eq!(snapshot(&session).await, before);
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn paste_auxiliary_scene_related_template_undo_redo_restores_both_scenes() {
    let fixture = fixture();
    let mut document = fixture["cases"][0]["inputDocument"].clone();
    let mut auxiliary = document["scenes"][0].clone();
    auxiliary["sceneId"] = json!("scene-b");
    auxiliary["payload"]["id"] = json!("scene-b");
    auxiliary["payload"]["isMain"] = json!(false);
    auxiliary["payload"]["order"] = json!(1);
    document["scenes"].as_array_mut().unwrap().push(auxiliary);
    document["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{"id":"linked-template","type":"template-clip","name":"Linked B","startTime":0,"duration":1000,"trimStart":0,"trimEnd":0,"params":{"opacity":1},"templateId":"scene-b","templateScene":document["scenes"][1]["payload"].clone()}]);
    let before = document.clone();
    let session = open(&document).await;
    let payload = json!({"payloadVersion":1,"time":100,"tracks":[{"sourceTrackId":"source-overlay","newTrackId":"aux-paste-track","trackType":"video","elements":[{"newElementId":"aux-paste-element","elementData":{"type":"video","name":"Auxiliary","startTime":0,"duration":1000,"trimStart":0,"trimEnd":0,"params":{"opacity":1},"mediaId":"video-media"}}]}]});
    let edit = command(&payload, "paste-auxiliary", 0, "scene-b").expect("auxiliary paste parses");
    assert!(matches!(
        session.execute_edit(edit).await.unwrap(),
        rimecut_headless::TimelineEditResult::Applied { .. }
    ));
    let applied = snapshot(&session).await;
    assert_eq!(
        applied["scenes"][0]["payload"]["tracks"]["main"]["elements"][0]["templateScene"],
        applied["scenes"][1]["payload"]
    );
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        rimecut_headless::TimelineEditResult::Applied { .. }
    ));
    let undone = snapshot(&session).await;
    assert_eq!(
        canonical(&without_revision(undone)),
        canonical(&without_revision(before))
    );
    assert!(matches!(
        session.redo_edit().await.unwrap(),
        rimecut_headless::TimelineEditResult::Applied { .. }
    ));
    let redone = snapshot(&session).await;
    assert_eq!(
        canonical(&without_revision(redone)),
        canonical(&without_revision(applied))
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn paste_history_undo_redo_preserves_later_navigation() {
    let fixture = fixture();
    let mut document = fixture["cases"][0]["inputDocument"].clone();
    let mut second = document["scenes"][0].clone();
    second["sceneId"] = json!("scene-b");
    second["payload"]["id"] = json!("scene-b");
    second["payload"]["isMain"] = json!(false);
    second["payload"]["order"] = json!(1);
    document["scenes"].as_array_mut().unwrap().push(second);
    let session = open(&document).await;
    let valid = case_by_name(&fixture, "rich-all-types-and-identity");
    let edit = command(&valid["payload"], "paste-history", 0, "scene-main").expect("paste parses");
    assert!(matches!(
        session.execute_edit(edit).await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    let navigation = ProjectCommand {
        kind: ProjectCommandKind::ProjectTransaction,
        command_id: "navigate-after-paste".into(),
        expected_revision: session.describe().revision.counter,
        payload: json!({"payloadVersion":1,"history":"none","operations":[{"op":"scene.set-current","sceneId":"scene-b"}]}),
    };
    assert!(matches!(
        session.apply(navigation).await.unwrap(),
        rimecut_headless::ProjectCommandResult::Applied { .. }
    ));
    assert_eq!(snapshot(&session).await["currentSceneId"], "scene-b");
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(snapshot(&session).await["currentSceneId"], "scene-b");
    assert!(matches!(
        session.redo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(snapshot(&session).await["currentSceneId"], "scene-b");
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn paste_retry_same_id_conflict_and_stale_revision_are_atomic() {
    let fixture = fixture();
    let valid = case_by_name(&fixture, "rich-all-types-and-identity");
    let failed = case_by_name(&fixture, "late-missing-media-is-atomic");
    let session = open(&fixture["cases"][0]["inputDocument"]).await;
    let rejected =
        command(&failed["payload"], "paste-retry", 0, "scene-main").expect("failed payload parses");
    assert!(matches!(
        session.execute_edit(rejected).await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    let before = snapshot(&session).await;
    let first =
        command(&valid["payload"], "paste-retry", 0, "scene-main").expect("valid retry parses");
    assert!(matches!(
        session.execute_edit(first.clone()).await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    let after = snapshot(&session).await;
    let mut conflict = valid["payload"].clone();
    conflict["tracks"][0]["newTrackId"] = json!("conflicting-track");
    let conflict_cmd = command(&conflict, "paste-retry", 1, "scene-main").expect("conflict parses");
    assert!(matches!(
        session.execute_edit(conflict_cmd).await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(snapshot(&session).await, after);
    let stale = command(&valid["payload"], "paste-stale", 0, "scene-main").expect("stale parses");
    assert!(matches!(
        session.execute_edit(stale).await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(snapshot(&session).await, after);
    assert_ne!(canonical(&before), canonical(&after));
    session.dispose().await.expect("dispose");
}

#[test]
fn public_paste_parser_rejects_fixture_negative_cases() {
    for case in fixture()["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["parserAccepts"] == false)
    {
        assert!(
            command(
                &case["payload"],
                "paste-invalid",
                0,
                case["sceneId"].as_str().unwrap()
            )
            .is_none(),
            "{}",
            case["name"]
        );
    }
}
