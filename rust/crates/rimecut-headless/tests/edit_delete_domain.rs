use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn element(id: &str, start: i64, duration: i64) -> Value {
    json!({
        "id": id,
        "type": "video",
        "startTime": start,
        "duration": duration,
        "opaqueElement": { "preserve": id },
        "effects": [{ "id": format!("effect-{id}"), "unknownEffect": true }],
    })
}

fn document(main: Vec<Value>) -> Value {
    json!({
        "scenes": [{
            "sceneId": "scene",
            "payload": { "scenePayload": {
                "id": "scene",
                "opaqueScene": { "keep": ["scene"] },
                "tracks": {
                    "main": {
                        "id": "main",
                        "type": "video",
                        "opaqueTrack": { "keep": ["track"] },
                        "elements": main,
                        "transitions": [
                            { "elementAId": "target", "elementBId": "later", "unknownTransition": { "delete": true } },
                            { "elementAId": "later", "elementBId": "third", "unknownTransition": { "keep": true } }
                        ]
                    },
                    "overlay": [{
                        "id": "graphics",
                        "type": "graphic",
                        "opaqueTrack": "stays",
                        "elements": [{
                            "id": "gauge",
                            "type": "gauge",
                            "startTime": 0,
                            "duration": 10,
                            "gaugeOpaque": { "needle": 4 }
                        }, {
                            "id": "sticker",
                            "type": "sticker",
                            "startTime": 10,
                            "duration": 10,
                            "stickerOpaque": { "asset": "future" }
                        }]
                    }],
                    "audio": []
                }
            }}
        }]
    })
}

fn command(kind: &str, payload: Value) -> Value {
    json!({
        "kind": kind,
        "commandId": "delete",
        "expectedRevision": 1,
        "sceneId": "scene",
        "payload": payload,
    })
}

fn applied(document: &Value, command: &Value) -> Value {
    match execute_edit_on_document(document, command) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        EditExecOutcome::AppliedWithSettings { .. } => panic!("unexpected settings outcome"),
        EditExecOutcome::Rejected(rejection) => panic!("expected applied edit: {rejection:?}"),
    }
}

fn rejected(document: &Value, command: &Value) {
    assert!(matches!(
        execute_edit_on_document(document, command),
        EditExecOutcome::Rejected(_)
    ));
}

fn starts(scene: &Value) -> Vec<(&str, i64)> {
    scene["tracks"]["main"]["elements"]
        .as_array()
        .unwrap()
        .iter()
        .map(|element| {
            (
                element["id"].as_str().unwrap(),
                element["startTime"].as_i64().unwrap(),
            )
        })
        .collect()
}

#[test]
fn raw_delete_preserves_opaque_scene_track_and_surviving_elements() {
    let source = document(vec![element("target", 10, 10), element("later", 30, 10)]);
    let scene = applied(
        &source,
        &command(
            "timeline.delete",
            json!({ "payloadVersion": 1, "elementId": "target" }),
        ),
    );
    assert_eq!(scene["opaqueScene"], json!({ "keep": ["scene"] }));
    assert_eq!(
        scene["tracks"]["main"]["opaqueTrack"],
        json!({ "keep": ["track"] })
    );
    assert_eq!(
        scene["tracks"]["main"]["elements"][0]["opaqueElement"],
        json!({ "preserve": "later" })
    );
    assert_eq!(
        scene["tracks"]["main"]["elements"][0]["effects"][0]["unknownEffect"],
        true
    );
    assert_eq!(
        scene["tracks"]["overlay"][0]["elements"][0]["gaugeOpaque"],
        json!({ "needle": 4 })
    );
    assert_eq!(
        scene["tracks"]["overlay"][0]["elements"][1]["stickerOpaque"],
        json!({ "asset": "future" })
    );
}

#[test]
fn delete_rejects_source_mismatch_and_invalid_optional_fields_without_mutation() {
    let source = document(vec![element("target", 10, 10)]);
    for (field, value) in [
        ("sourceTrackId", Value::Null),
        ("sourceTrackId", json!("")),
        ("removeConnectedTransitions", Value::Null),
        ("removeConnectedTransitions", json!("yes")),
    ] {
        let mut payload = json!({ "payloadVersion": 1, "elementId": "target" });
        payload[field] = value;
        rejected(&source, &command("timeline.delete", payload));
        assert_eq!(
            source["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
    rejected(
        &source,
        &command(
            "timeline.delete",
            json!({ "payloadVersion": 1, "elementId": "target", "sourceTrackId": "graphics" }),
        ),
    );
}

#[test]
fn delete_optionally_removes_only_connected_transitions_losslessly() {
    let source = document(vec![
        element("target", 10, 10),
        element("later", 30, 10),
        element("third", 50, 10),
    ]);
    let retained = applied(
        &source,
        &command(
            "timeline.delete",
            json!({ "payloadVersion": 1, "elementId": "target" }),
        ),
    );
    assert_eq!(
        retained["tracks"]["main"]["transitions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let cleaned = applied(
        &source,
        &command(
            "timeline.delete",
            json!({ "payloadVersion": 1, "elementId": "target", "removeConnectedTransitions": true }),
        ),
    );
    assert_eq!(
        cleaned["tracks"]["main"]["transitions"],
        json!([{ "elementAId": "later", "elementBId": "third", "unknownTransition": { "keep": true } }])
    );
}

#[test]
fn ripple_delete_validates_optional_fields_and_keeps_leave_positions() {
    let source = document(vec![element("target", 10, 10), element("later", 30, 10)]);
    for (field, value) in [
        ("sourceTrackId", Value::Null),
        ("removeConnectedTransitions", Value::Null),
    ] {
        let mut payload =
            json!({ "payloadVersion": 1, "elementId": "target", "gapPolicy": "leave" });
        payload[field] = value;
        rejected(&source, &command("timeline.ripple-delete", payload));
    }
    let scene = applied(
        &source,
        &command(
            "timeline.ripple-delete",
            json!({ "payloadVersion": 1, "elementId": "target", "gapPolicy": "leave", "sourceTrackId": "main" }),
        ),
    );
    assert_eq!(starts(&scene), vec![("later", 30)]);
}

#[test]
fn standalone_ripple_close_shifts_all_same_track_elements_at_or_after_removed_start() {
    let source = document(vec![
        element("before", 5, 10),
        element("target", 10, 10),
        element("overlap", 10, 2),
        element("later", 30, 10),
    ]);
    let scene = applied(
        &source,
        &command(
            "timeline.ripple-delete",
            json!({ "payloadVersion": 1, "elementId": "target", "gapPolicy": "close" }),
        ),
    );
    assert_eq!(
        starts(&scene),
        vec![("before", 5), ("overlap", 0), ("later", 20)]
    );
}

#[test]
fn batch_ripple_close_uses_original_state_union_and_rejects_late_failure_atomically() {
    let source = document(vec![
        element("a", 10, 20),
        element("b", 20, 20),
        element("c", 50, 10),
        element("d", 80, 10),
    ]);
    let batch = command(
        "timeline.batch",
        json!({
            "payloadVersion": 1,
            "ripplePolicy": "close",
            "operations": [
                { "kind": "timeline.delete", "payload": { "payloadVersion": 1, "elementId": "a" } },
                { "kind": "timeline.ripple-delete", "payload": { "payloadVersion": 1, "elementId": "b", "gapPolicy": "leave" } }
            ]
        }),
    );
    let scene = applied(&source, &batch);
    assert_eq!(starts(&scene), vec![("c", 20), ("d", 50)]);

    let mut failed = batch;
    failed["payload"]["operations"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "kind": "timeline.delete", "payload": { "payloadVersion": 1, "elementId": "missing" }
        }));
    rejected(&source, &failed);
    assert_eq!(
        source,
        document(vec![
            element("a", 10, 20),
            element("b", 20, 20),
            element("c", 50, 10),
            element("d", 80, 10)
        ])
    );
}

#[test]
fn batch_pruning_removes_empty_non_main_tracks_only() {
    let mut source = document(vec![element("target", 10, 10)]);
    source["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["elements"] =
        json!([element("overlay-target", 0, 10)]);
    let scene = applied(
        &source,
        &command(
            "timeline.batch",
            json!({
                "payloadVersion": 1,
                "pruneEmptyTracks": true,
                "operations": [{ "kind": "timeline.delete", "payload": { "payloadVersion": 1, "elementId": "overlay-target" } }]
            }),
        ),
    );
    assert_eq!(scene["tracks"]["main"]["id"], "main");
    assert!(scene["tracks"]["overlay"].as_array().unwrap().is_empty());
}

#[test]
fn unsafe_untouched_intervals_and_malformed_entries_reject_batch_ripple() {
    for invalid in [json!("bad"), json!(-1), json!(9_007_199_254_740_991_i64)] {
        let mut source = document(vec![element("target", 0, 10), element("later", 20, 10)]);
        source["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][1]
            ["startTime"] = invalid;
        let before = source.clone();
        rejected(
            &source,
            &command(
                "timeline.batch",
                json!({"payloadVersion":1,"ripplePolicy":"close","operations":[{"kind":"timeline.delete","payload":{"payloadVersion":1,"elementId":"target"}}]}),
            ),
        );
        assert_eq!(source, before);
    }
    let mut source = document(vec![element("target", 0, 10), element("later", 20, 10)]);
    source["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"]
        .as_array_mut()
        .unwrap()
        .push(json!(42));
    rejected(
        &source,
        &command(
            "timeline.batch",
            json!({"payloadVersion":1,"ripplePolicy":"close","operations":[{"kind":"timeline.delete","payload":{"payloadVersion":1,"elementId":"target"}}]}),
        ),
    );
}
