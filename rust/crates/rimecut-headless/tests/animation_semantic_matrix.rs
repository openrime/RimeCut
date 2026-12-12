//! Public Rust SDK semantic acceptance matrix for timeline.edit-animation and
//! timeline.edit-retime. The JSON fixture is independently authored and is
//! consumed by the WASM-backed TS twin.

use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, HeadlessSession,
    InMemoryEngineOptions, ProjectDocument, SessionOpenOptions, TimelineEditCommand,
    TimelineEditResult,
};
use serde_json::Value;

fn fixture() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/timeline-animation-semantic-matrix.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("semantic matrix fixture"))
        .expect("semantic matrix JSON")
}

fn seed() -> ProjectDocument {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/timeline-edit-parity-matrix.golden.json"
    );
    let matrix: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("parity fixture"))
            .expect("parity fixture JSON");
    let mut seed = matrix["seed"].clone();
    seed["media"] = serde_json::json!([]);
    seed["scenes"][0]["payload"]["tracks"]["main"]["elements"][0]["params"]["gain"] =
        serde_json::json!(0.2);
    serde_json::from_value(seed).expect("shared seed")
}

async fn open() -> std::sync::Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: seed(),
            user_providers: Default::default(),
        })
        .await
        .expect("open semantic session")
}

fn without_revision(mut document: Value) -> Value {
    document
        .as_object_mut()
        .expect("document object")
        .remove("revision");
    document
}

fn command(kind: &str, payload: &Value, id: &str, revision: u64) -> TimelineEditCommand {
    parse_timeline_edit_command(&serde_json::json!({
        "kind": kind, "commandId": id, "expectedRevision": revision,
        "sceneId": "scene-main", "payload": payload,
    }))
    .unwrap_or_else(|| panic!("semantic payload must parse: {kind}"))
}

fn assert_checks(payload: &Value, checks: &Value) {
    for check in checks.as_array().expect("checks") {
        let pointer = check["pointer"].as_str().expect("pointer");
        let actual = payload.pointer(pointer);
        if check["absent"] == true {
            assert!(actual.is_none(), "{pointer} must be absent");
        } else if let Some(tolerance) = check["absoluteTolerance"].as_f64() {
            let actual = actual
                .and_then(Value::as_f64)
                .expect("numeric floating reference");
            let expected = check["equals"]
                .as_f64()
                .expect("numeric expected reference");
            assert!(
                (actual - expected).abs() <= tolerance,
                "floating reference at {pointer}: {actual} != {expected}"
            );
        } else {
            let actual =
                actual.unwrap_or_else(|| panic!("missing semantic oracle value at {pointer}"));
            assert_eq!(
                rimecut_timeline::payload::canonical_json_string(actual),
                rimecut_timeline::payload::canonical_json_string(&check["equals"]),
                "semantic oracle at {pointer}",
            );
        }
    }
}

async fn apply_journal(
    session: &std::sync::Arc<dyn HeadlessSession>,
    journal: Option<&Vec<Value>>,
) {
    for (index, setup) in journal.into_iter().flatten().enumerate() {
        let revision = session
            .snapshot()
            .await
            .expect("setup snapshot")
            .revision
            .counter;
        let kind = setup["kind"].as_str().expect("setup kind");
        let result = session
            .execute_edit(command(
                kind,
                &setup["payload"],
                &format!("setup-{index}"),
                revision,
            ))
            .await
            .expect("setup transport");
        assert!(
            matches!(result, TimelineEditResult::Applied { .. }),
            "setup must apply: {result:?}"
        );
    }
}

#[tokio::test]
async fn public_sdk_executes_all_fourteen_animation_and_retime_actions() {
    let fixture_value = fixture();
    let cases = fixture_value["cases"].as_array().expect("semantic cases");
    assert!(
        cases.len() >= 14,
        "14 required action cases plus family coverage"
    );
    let mut names = std::collections::BTreeSet::new();
    let mut actions = std::collections::BTreeSet::new();
    let mut native_evidence = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        names.insert(case["name"].as_str().expect("case name"));
        actions.insert(format!(
            "{}:{}",
            case["kind"].as_str().expect("kind"),
            case["payload"]["action"].as_str().expect("action")
        ));
        let session = open().await;
        apply_journal(&session, case["setup"].as_array()).await;
        let before = serde_json::to_value(session.snapshot().await.expect("baseline snapshot"))
            .expect("baseline JSON");
        let revision = before["revision"]["counter"].as_u64().expect("revision");
        let kind = case["kind"].as_str().expect("kind");
        let result = session
            .execute_edit(command(
                kind,
                &case["payload"],
                &format!("semantic-{index}"),
                revision,
            ))
            .await
            .expect("semantic transport");
        assert!(
            matches!(result, TimelineEditResult::Applied { .. }),
            "{kind}/{} must apply: {result:?}",
            case["name"]
        );
        let applied = serde_json::to_value(session.snapshot().await.expect("applied snapshot"))
            .expect("applied JSON");
        native_evidence.push(serde_json::json!({"name":case["name"],"applied":applied}));
        assert_checks(&applied["scenes"][0]["payload"], &case["checks"]);
        let undone = session.undo_edit().await.expect("undo transport");
        assert!(
            matches!(undone, TimelineEditResult::Applied { .. }),
            "{} undo",
            case["name"]
        );
        let undone_doc = serde_json::to_value(session.snapshot().await.expect("undo snapshot"))
            .expect("undo JSON");
        assert_eq!(
            undone_doc["revision"]["counter"],
            serde_json::json!(revision + 2)
        );
        assert_eq!(
            without_revision(undone_doc),
            without_revision(before),
            "{} restores full document",
            case["name"]
        );
        let redone = session.redo_edit().await.expect("redo transport");
        assert!(
            matches!(redone, TimelineEditResult::Applied { .. }),
            "{} redo",
            case["name"]
        );
        let redone_doc = serde_json::to_value(session.snapshot().await.expect("redo snapshot"))
            .expect("redo JSON");
        assert_eq!(
            redone_doc["revision"]["counter"],
            serde_json::json!(revision + 3)
        );
        assert_eq!(
            without_revision(redone_doc),
            without_revision(applied),
            "{} restores applied document",
            case["name"]
        );
        session.dispose().await.expect("dispose");
    }
    assert_eq!(
        names.len(),
        cases.len(),
        "each semantic case has a unique identity"
    );
    assert_eq!(
        actions.len(),
        14,
        "all fourteen new-kind actions are covered"
    );
    if let Some(path) = std::env::var_os("RIMECUT_ANIMATION_NATIVE_MATRIX") {
        std::fs::write(
            path,
            serde_json::to_vec_pretty(&native_evidence).expect("native evidence JSON"),
        )
        .expect("write native consumer evidence");
    }
}

#[tokio::test]
async fn malformed_late_semantic_batch_is_atomic() {
    let session = open().await;
    let before = session.snapshot().await.expect("baseline snapshot");
    let raw = serde_json::json!({
        "kind":"timeline.batch", "commandId":"late-malformed", "expectedRevision":before.revision.counter,
        "sceneId":"scene-main", "payload":{"payloadVersion":1,"operations":[
            {"kind":"timeline.edit-animation","payload":fixture()["cases"][0]["payload"]},
            {"kind":"timeline.edit-retime","payload":{"payloadVersion":1,"sourceTrackId":"main","elementId":"missing","action":"set-constant","rate":2}}
        ]}
    });
    let parsed =
        parse_timeline_edit_command(&raw).expect("batch parses before semantic validation");
    let result = session.execute_edit(parsed).await.expect("batch transport");
    assert!(
        matches!(result, TimelineEditResult::Failed { .. }),
        "malformed late batch rejects"
    );
    assert_eq!(
        serde_json::to_value(session.snapshot().await.expect("after snapshot"))
            .expect("after JSON"),
        serde_json::to_value(before).expect("before JSON"),
        "late rejection is atomic",
    );
    session.dispose().await.expect("dispose");
}
