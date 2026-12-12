//! Public native SDK acceptance, sharing fixed full-scene oracles with actual WASM.
use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, HeadlessSession,
    InMemoryEngineOptions, ProjectDocument, SessionOpenOptions, TimelineEditCommand,
    TimelineEditMovementPayload, TimelineEditResult, TimelineMovementAction,
};
use serde_json::{json, Value};
use std::sync::Arc;

fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/timeline-movement-semantic-matrix.json"
    )))
    .expect("independent movement matrix JSON")
}

async fn open(document: &Value) -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: serde_json::from_value::<ProjectDocument>(document.clone())
                .expect("complete explicit movement document"),
            user_providers: Default::default(),
        })
        .await
        .expect("open production native timeline engine")
}

fn command(kind: &str, payload: &Value, id: &str, revision: u64) -> TimelineEditCommand {
    parse_timeline_edit_command(&json!({
        "kind": kind, "commandId": id, "expectedRevision": revision,
        "sceneId": "scene-main", "payload": payload
    }))
    .expect("portable movement command parses")
}

fn canonical(value: &Value) -> String {
    rimecut_timeline::payload::canonical_json_string(value)
}

fn equal(actual: &Value, expected: &Value, context: &str) {
    assert_eq!(canonical(actual), canonical(expected), "{context}");
}

fn without_revision(mut document: Value) -> Value {
    document
        .as_object_mut()
        .expect("document object")
        .remove("revision");
    document
}

async fn snapshot(session: &Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(session.snapshot().await.expect("snapshot")).expect("snapshot JSON")
}

#[test]
fn all_six_public_typed_actions_round_trip_fractional_timing_and_required_nullable_easing() {
    let fixture = fixture();
    let mut actions = std::collections::BTreeSet::new();
    for case in fixture["cases"].as_array().expect("cases") {
        let payload = &case["payload"];
        let typed: TimelineEditMovementPayload = serde_json::from_value(payload.clone())
            .expect("public SDK movement payload deserializes");
        actions.insert(match &typed.action {
            TimelineMovementAction::ApplyPreset { .. } => "apply-preset",
            TimelineMovementAction::UpdateRange { .. } => "update-range",
            TimelineMovementAction::SetFovEndpoints { .. } => "set-fov-endpoints",
            TimelineMovementAction::SetChannelCurve { .. } => "set-channel-curve",
            TimelineMovementAction::SetTransitionEasing { .. } => "set-transition-easing",
            TimelineMovementAction::Remove { .. } => "remove",
        });
        equal(
            &serde_json::to_value(&typed).expect("typed JSON"),
            payload,
            "typed semantic round trip",
        );
        assert!(
            payload.get("eligible").is_none(),
            "eligibility is never caller supplied"
        );
        if case["name"] == "fractional-move-and-resize-retains-visible-window" {
            match typed.action {
                TimelineMovementAction::UpdateRange {
                    start_time,
                    duration,
                    ..
                } => {
                    assert_eq!(start_time, Some(48000.75));
                    assert_eq!(duration, Some(36000.125));
                }
                _ => panic!("fractional case must use the typed update action"),
            }
        }
    }
    assert_eq!(actions.len(), 6);
    for action in ["set-channel-curve", "set-transition-easing"] {
        let mut payload = fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["payload"]["action"] == action)
            .unwrap()["payload"]
            .clone();
        payload.as_object_mut().unwrap().remove("easing");
        assert!(serde_json::from_value::<TimelineEditMovementPayload>(payload.clone()).is_err());
        payload["easing"] = Value::Null;
        let typed: TimelineEditMovementPayload = serde_json::from_value(payload).unwrap();
        assert_eq!(serde_json::to_value(typed).unwrap()["easing"], Value::Null);
    }
    let mut forged = fixture["cases"][7]["payload"].clone();
    forged["eligible"] = json!(true);
    assert!(serde_json::from_value::<TimelineEditMovementPayload>(forged).is_err());
}

#[tokio::test]
async fn production_sdk_matches_independent_full_raw_scenes_and_monotonic_history() {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().expect("cases");
    assert!(
        cases.len() >= 30,
        "six actions and independent boundary cases"
    );
    let mut evidence = Vec::new();
    let mut names = std::collections::BTreeSet::new();
    for (index, case) in cases.iter().enumerate() {
        let name = case["name"].as_str().expect("case name");
        assert!(names.insert(name), "unique case identity");
        let session = open(&case["inputDocument"]).await;
        let before = snapshot(&session).await;
        let revision = before["revision"]["counter"].as_u64().expect("revision");
        let edit = command(
            "timeline.edit-movement",
            &case["payload"],
            &format!("movement-{index}"),
            revision,
        );
        let result = session
            .execute_edit(edit.clone())
            .await
            .expect("edit transport");
        let applied = snapshot(&session).await;
        if case["status"] == "failed" {
            assert!(
                matches!(result, TimelineEditResult::Failed { .. }),
                "{name}: {result:?}"
            );
            equal(
                &applied,
                &before,
                &format!("{name}: atomic full document rejection"),
            );
        } else {
            assert!(
                matches!(result, TimelineEditResult::Applied { .. }),
                "{name}: {result:?}"
            );
            equal(
                &applied["scenes"][0]["payload"],
                &case["expectedScene"],
                &format!("{name}: full raw scene oracle"),
            );
            equal(
                &applied["timeline"],
                &case["expectedTimeline"],
                &format!("{name}: production finalizer settings"),
            );
            assert_eq!(applied["revision"]["counter"], json!(revision + 1));
            for reference in case["mathReferences"].as_array().into_iter().flatten() {
                let pointer = reference["pointer"].as_str().unwrap();
                let actual = applied["scenes"][0]["payload"]
                    .pointer(pointer)
                    .and_then(Value::as_f64)
                    .unwrap();
                let expected = reference["expected"].as_f64().unwrap();
                assert!(
                    (actual - expected).abs() <= reference["absoluteTolerance"].as_f64().unwrap(),
                    "{name}: external FOV oracle"
                );
            }
            session
                .execute_edit(edit)
                .await
                .expect("idempotent replay transport");
            equal(
                &snapshot(&session).await,
                &applied,
                &format!("{name}: stable operation identity replay"),
            );
            assert!(matches!(
                session.undo_edit().await.unwrap(),
                TimelineEditResult::Applied { .. }
            ));
            let undone = snapshot(&session).await;
            assert_eq!(undone["revision"]["counter"], json!(revision + 2));
            equal(
                &without_revision(undone),
                &without_revision(before.clone()),
                &format!("{name}: full undo"),
            );
            assert!(matches!(
                session.redo_edit().await.unwrap(),
                TimelineEditResult::Applied { .. }
            ));
            let redone = snapshot(&session).await;
            assert_eq!(redone["revision"]["counter"], json!(revision + 3));
            equal(
                &without_revision(redone),
                &without_revision(applied.clone()),
                &format!("{name}: full redo"),
            );
        }
        evidence.push(json!({"name":name,"status":case["status"],"applied":applied}));
        session.dispose().await.expect("dispose");
    }
    if let Some(path) = std::env::var_os("RIMECUT_MOVEMENT_NATIVE_MATRIX") {
        std::fs::write(path, serde_json::to_vec_pretty(&evidence).unwrap())
            .expect("write exact native evidence");
    }
}

#[tokio::test]
async fn late_overlap_in_a_real_movement_batch_rolls_back_all_raw_state() {
    let fixture = fixture();
    let session = open(&fixture["seed"]).await;
    let before = snapshot(&session).await;
    let batch = command(
        "timeline.batch",
        &json!({"payloadVersion":1,"operations":[
            {"kind":"timeline.edit-movement","payload":{"payloadVersion":1,"sourceTrackId":"source-main","elementId":"source-video","action":"update-range","movementId":"movement-a","duration":36000.25}},
            {"kind":"timeline.edit-movement","payload":{"payloadVersion":1,"sourceTrackId":"source-main","elementId":"source-video","action":"apply-preset","movementId":"late-overlap","startTime":24000,"preset":{"id":"late","label":"Overlap","duration":12000,"channels":{"panorama.pan":[{"time":0,"value":0},{"time":1,"value":0}]},"params":{}}}}
        ]}),
        "movement-late-overlap",
        0,
    );
    assert!(matches!(
        session.execute_edit(batch).await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    equal(
        &snapshot(&session).await,
        &before,
        "late overlap leaves complete document unchanged",
    );
    session.dispose().await.unwrap();
}
