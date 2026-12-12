use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, InMemoryEngineOptions,
    ProjectDocument, SessionOpenOptions, TimelineEditResult,
};
use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn point(id: &str, x: f64, y: f64, in_x: f64, in_y: f64, out_x: f64, out_y: f64) -> Value {
    json!({"id":id,"x":x,"y":y,"inX":in_x,"inY":in_y,"outX":out_x,"outY":out_y,"vendor":{"point":id}})
}
fn path() -> Value {
    json!([
        point("a", -0.4, 0.0, 0.0, 0.0, 0.2, 0.4),
        point("b", 0.4, 0.0, -0.2, 0.4, 0.0, 0.0),
        point("c", 0.0, -0.4, 0.0, 0.0, 0.0, 0.0)
    ])
}
fn mask() -> Value {
    json!({"id":"m","type":"freeform","vendor":{"mask":[null,{"keep":true}]},"params":{"path":path(),"closed":true,"centerX":0.0,"centerY":0.0,"rotation":0.0,"scale":1.0,"feather":10,"inverted":false,"vendor":{"params":[1,true,null]}}})
}
fn channel() -> Value {
    json!({"keys":[{"id":"left","time":0,"value":0.0,"segmentToNext":"linear","vendor":{"key":"left"}},{"id":"right","time":100,"value":0.2,"vendor":{"key":"right"}}],"extrapolation":{"before":"hold","after":"hold"},"vendor":{"channel":true}})
}
fn document() -> Value {
    let video = json!({"id":"v","type":"video","name":"Clip","startTime":0,"duration":1000,"trimStart":0,"trimEnd":0,"mediaId":"media","sourceDuration":1000,"params":{"opacity":0.8},"masks":[mask()],"effects":[{"id":"fx","type":"plugin","params":{"opaque":[1,2]},"enabled":true}],"vendor":{"element":true},"animations":{"masks.m.params.centerX":channel(),"opacity":{"keys":[{"id":"opacity","time":0,"value":0.8}],"vendor":"unrelated"}}});
    let tracks = json!({"main":{"id":"main","name":"Main","type":"video","vendor":{"track":true},"elements":[video]},"overlay":[{"id":"graphic","type":"graphic","elements":[{"id":"g","type":"gauge","vendor":{"gauge":[true,null]}}]}],"audio":[]});
    let scene_payload = json!({"id":"s","name":"Mask scene","isMain":true,"order":0,"bookmarks":[],"vendor":{"scene":[1,2]},"tracks":tracks});
    let scene = json!({"sceneId":"s","ownerFeatureId":"rimecut.timeline","payloadSchemaVersion":1,"payloadHash":"0".repeat(64),"payload":{"scenePayload":scene_payload,"vendor":{"wrapper":"keep"}}});
    json!({"projectId":"mask-acceptance","schemaVersion":2,"revision":{"counter":0,"hash":"0".repeat(64)},"metadata":{"title":"Masks","createdAtMs":0,"updatedAtMs":0,"host":{"platform":"test","appVersion":"0.5.0"}},"providers":{},"timeline":{"durationMicroseconds":4000000,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2},"scenes":[scene]})
}
fn scene(doc: &Value) -> &Value {
    &doc["scenes"][0]["payload"]["scenePayload"]
}
fn scene_mut(doc: &mut Value) -> &mut Value {
    &mut doc["scenes"][0]["payload"]["scenePayload"]
}
fn element(scene: &Value) -> &Value {
    &scene["tracks"]["main"]["elements"][0]
}
fn element_mut(scene: &mut Value) -> &mut Value {
    &mut scene["tracks"]["main"]["elements"][0]
}
fn command(action: &str, fields: Value) -> Value {
    let mut payload =
        json!({"payloadVersion":1,"elementId":"v","sourceTrackId":"main","action":action});
    payload
        .as_object_mut()
        .expect("payload")
        .extend(fields.as_object().expect("fields").clone());
    json!({"kind":"timeline.edit-mask","commandId":"mask","expectedRevision":0,"sceneId":"s","payload":payload})
}
fn applied(doc: &Value, raw: &Value) -> Value {
    let before = doc.clone();
    let typed = parse_timeline_edit_command(raw).expect("strict public mask protocol");
    let wire = serde_json::to_value(typed).expect("serialize intent");
    assert_eq!(wire, *raw);
    let result = match execute_edit_on_document(doc, &wire) {
        EditExecOutcome::Applied {
            scene_id,
            scene_payload,
        } => {
            assert_eq!(scene_id, "s");
            scene_payload
        }
        other => panic!("expected applied mask edit: {other:?}"),
    };
    assert_eq!(*doc, before);
    result
}
fn rejected(doc: &Value, raw: &Value, reason: &str) {
    let before = doc.clone();
    match execute_edit_on_document(doc, raw) {
        EditExecOutcome::Rejected(error) => assert_eq!(error.reason, reason, "{error:?}"),
        other => panic!("expected rejection: {other:?}"),
    }
    assert_eq!(*doc, before);
}
fn without_path(mut scene: Value) -> Value {
    element_mut(&mut scene)["masks"][0]["params"]
        .as_object_mut()
        .expect("params")
        .remove("path");
    scene
}
fn bounds() -> Value {
    json!({"cx":100.0,"cy":100.0,"width":200.0,"height":100.0,"rotation":37.0})
}
fn assert_path(actual: &Value, expected: &Value) {
    let actual = actual.as_array().expect("array path");
    let expected = expected.as_array().expect("array path");
    assert_eq!(actual.len(), expected.len());
    for (actual, expected) in actual.iter().zip(expected) {
        assert_eq!(
            actual.as_object().expect("point").len(),
            expected.as_object().expect("point").len()
        );
        for (key, value) in expected.as_object().expect("point") {
            match value.as_f64() {
                Some(expected_number) => assert!(
                    (actual[key].as_f64().expect("number") - expected_number).abs() < 1e-10,
                    "{} {key}",
                    actual["id"]
                ),
                None => assert_eq!(actual[key], *value, "{} {key}", actual["id"]),
            }
        }
    }
}

#[test]
fn replace_and_invert_have_complete_raw_oracles_and_retain_animations() {
    let doc = document();
    let replacement = json!([{"id":"plugin-mask","type":"plugin:mask","params":{"nested":{"points":[[1,2],[3,4]]},"nullable":null},"vendor":[null,true,{"id":"opaque"}]}]);
    let mut expected = scene(&doc).clone();
    element_mut(&mut expected)["masks"] = replacement.clone();
    assert_eq!(
        applied(&doc, &command("replace-list", json!({"masks":replacement}))),
        expected
    );
    let mut expected = scene(&doc).clone();
    element_mut(&mut expected)["masks"][0]["params"]["inverted"] = json!(true);
    assert_eq!(
        applied(
            &doc,
            &command("set-inverted", json!({"maskId":"m","inverted":true}))
        ),
        expected
    );
}

#[test]
fn remove_cleans_only_recognized_mask_numeric_channels() {
    let mut doc = document();
    let animations = element_mut(scene_mut(&mut doc))["animations"]
        .as_object_mut()
        .expect("animations");
    for path in [
        "masks.m.params.centerX.extra",
        "masks.m.params.vendor",
        "masks.m.params.",
        "masks.m.centerX",
        "masks.other.params.centerX",
        "masks..params.centerX",
    ] {
        animations.insert(path.into(), json!({"opaque":{"keep":path}}));
    }
    animations.insert("masks.m.params.rotation".into(), channel());
    let mut expected = scene(&doc).clone();
    element_mut(&mut expected)["masks"] = json!([]);
    let animations = element_mut(&mut expected)["animations"]
        .as_object_mut()
        .expect("animations");
    animations.remove("masks.m.params.centerX");
    animations.remove("masks.m.params.rotation");
    assert_eq!(
        applied(&doc, &command("remove", json!({"maskId":"m"}))),
        expected
    );
    element_mut(scene_mut(&mut doc))["animations"] = json!({"masks.m.params.centerX":channel()});
    assert!(
        element(&applied(&doc, &command("remove", json!({"maskId":"m"}))))
            .get("animations")
            .is_none()
    );
}

#[test]
fn captured_param_key_preserves_baseline_and_channel_extensions() {
    let doc = document();
    let actual = applied(
        &doc,
        &command(
            "params",
            json!({"maskId":"m","params":{"centerX":0.4,"label":"changed","inverted":true},"localTime":50,"keyframeIds":{"centerX":"inserted-at-50"}}),
        ),
    );
    let mut expected = scene(&doc).clone();
    element_mut(&mut expected)["masks"][0]["params"]["label"] = json!("changed");
    element_mut(&mut expected)["masks"][0]["params"]["inverted"] = json!(true);
    element_mut(&mut expected)["animations"]["masks.m.params.centerX"]["keys"] = json!([{"id":"left","time":0,"value":0.0,"segmentToNext":"linear","tangentMode":"flat","vendor":{"key":"left"}},{"id":"inserted-at-50","time":50,"value":0.4,"segmentToNext":"linear","tangentMode":"flat"},{"id":"right","time":100,"value":0.2,"segmentToNext":"linear","tangentMode":"flat","vendor":{"key":"right"}}]);
    assert_eq!(actual, expected);
    rejected(
        &doc,
        &command(
            "params",
            json!({"maskId":"m","params":{"centerX":0.4},"localTime":50}),
        ),
        "payload-invalid",
    );
}

#[test]
fn deletion_and_animated_cubic_insertion_have_independent_path_oracles() {
    let doc = document();
    let actual = applied(
        &doc,
        &command("delete-points", json!({"maskId":"m","pointIds":["b"]})),
    );
    assert_path(
        &element(&actual)["masks"][0]["params"]["path"],
        &json!([
            point("a", -0.4, 0.0, 0.0, 0.0, 0.2, 0.4),
            point("c", 0.0, -0.4, 0.0, 0.0, 0.0, 0.0)
        ]),
    );
    let mut expected = scene(&doc).clone();
    element_mut(&mut expected)["masks"][0]["params"]["closed"] = json!(false);
    assert_eq!(without_path(actual), without_path(expected));
    let mut doc = document();
    element_mut(scene_mut(&mut doc))["masks"][0]["params"]["closed"] = json!(false);
    element_mut(scene_mut(&mut doc))["masks"][0]["params"]["path"] = json!([
        point("a", -0.4, 0.0, 0.0, 0.0, 0.2, 0.4),
        point("b", 0.4, 0.0, -0.2, 0.4, 0.0, 0.0)
    ]);
    let actual = applied(
        &doc,
        &command(
            "insert-point",
            json!({"maskId":"m","pointId":"inserted","segmentIndex":0,"canvasPoint":{"x":120.0,"y":130.0},"bounds":bounds(),"localTime":50}),
        ),
    );
    assert_path(
        &element(&actual)["masks"][0]["params"]["path"],
        &json!([point("a",-0.4,0.0,0.0,0.0,0.1,0.2),{"id":"inserted","x":0.0,"y":0.3,"inX":-0.15,"inY":0.0,"outX":0.15,"outY":0.0},point("b",0.4,0.0,-0.1,0.2,0.0,0.0)]),
    );
    assert_eq!(without_path(actual), without_path(scene(&doc).clone()));
}

#[test]
fn insert_point_segment_endpoint_ids_are_optional_but_strictly_paired() {
    let mut payload = command(
        "insert-point",
        json!({"maskId":"m","pointId":"paired","segmentIndex":0,"segmentStartPointId":"a","segmentEndPointId":"b","canvasPoint":{"x":120.0,"y":130.0},"bounds":bounds(),"localTime":50}),
    );
    assert!(parse_timeline_edit_command(&payload).is_some());
    payload["payload"]
        .as_object_mut()
        .expect("payload")
        .remove("segmentEndPointId");
    assert!(parse_timeline_edit_command(&payload).is_none());
    payload["payload"]["segmentEndPointId"] = json!("");
    assert!(parse_timeline_edit_command(&payload).is_none());
    payload["payload"]["segmentEndPointId"] = json!("b");
    payload["payload"]["segmentStartPointId"] = Value::Null;
    assert!(parse_timeline_edit_command(&payload).is_none());
}

#[test]
fn static_and_animated_append_follow_distinct_transform_persistence() {
    let mut doc = document();
    element_mut(scene_mut(&mut doc))["animations"]
        .as_object_mut()
        .expect("animations")
        .remove("masks.m.params.centerX");
    element_mut(scene_mut(&mut doc))["masks"][0]["params"]["path"] = json!([
        point("a", -0.25, 0.0, 0.0, 0.0, 0.0, 0.0),
        point("b", 0.25, 0.0, 0.0, 0.0, 0.0, 0.0)
    ]);
    let raw = command(
        "append-point",
        json!({"maskId":"m","pointId":"appended","canvasPoint":{"x":250.0,"y":150.0},"bounds":bounds(),"localTime":50}),
    );
    let actual = applied(&doc, &raw);
    assert_path(
        &element(&actual)["masks"][0]["params"]["path"],
        &json!([point("a",-0.5,-0.25,0.0,0.0,0.0,0.0),point("b",0.0,-0.25,0.0,0.0,0.0,0.0),{"id":"appended","x":0.5,"y":0.25,"inX":0.0,"inY":0.0,"outX":0.0,"outY":0.0}]),
    );
    let mut expected = scene(&doc).clone();
    element_mut(&mut expected)["masks"][0]["params"]["centerX"] = json!(0.25);
    element_mut(&mut expected)["masks"][0]["params"]["centerY"] = json!(0.25);
    assert_eq!(without_path(actual), without_path(expected));
    element_mut(scene_mut(&mut doc))["animations"]["masks.m.params.centerX"] = channel();
    let actual = applied(&doc, &raw);
    assert_path(
        &element(&actual)["masks"][0]["params"]["path"],
        &json!([point("a",-0.25,0.0,0.0,0.0,0.0,0.0),point("b",0.25,0.0,0.0,0.0,0.0,0.0),{"id":"appended","x":0.65,"y":0.5,"inX":0.0,"inY":0.0,"outX":0.0,"outY":0.0}]),
    );
    assert_eq!(without_path(actual), without_path(scene(&doc).clone()));
}

#[test]
fn first_static_append_resets_transform_and_uses_explicit_point_identity() {
    let mut doc = document();
    element_mut(scene_mut(&mut doc))["animations"]
        .as_object_mut()
        .expect("animations")
        .remove("masks.m.params.centerX");
    let params = &mut element_mut(scene_mut(&mut doc))["masks"][0]["params"];
    params["path"] = json!([]);
    params["rotation"] = json!(90.0);
    params["scale"] = json!(2.0);
    let actual = applied(
        &doc,
        &command(
            "append-point",
            json!({"maskId":"m","pointId":"first","canvasPoint":{"x":140.0,"y":70.0},"bounds":bounds(),"localTime":50}),
        ),
    );
    assert_path(
        &element(&actual)["masks"][0]["params"]["path"],
        &json!([{"id":"first","x":0.0,"y":0.0,"inX":0.0,"inY":0.0,"outX":0.0,"outY":0.0}]),
    );
    let mut expected = scene(&doc).clone();
    let params = &mut element_mut(&mut expected)["masks"][0]["params"];
    params["centerX"] = json!(0.2);
    params["centerY"] = json!(-0.3);
    params["rotation"] = json!(0.0);
    params["scale"] = json!(1.0);
    assert_eq!(without_path(actual), without_path(expected));
}

#[test]
fn capability_source_guard_duplicate_targets_and_late_batches_are_atomic() {
    for kind in [
        "video",
        "image",
        "graphic",
        "effect",
        "text",
        "gauge",
        "sticker",
        "audio",
        "template-clip",
    ] {
        let mut doc = document();
        element_mut(scene_mut(&mut doc))["type"] = json!(kind);
        let raw = command("replace-list", json!({"masks":[]}));
        if matches!(kind, "video" | "image" | "graphic" | "effect") {
            let mut expected = scene(&doc).clone();
            element_mut(&mut expected)["masks"] = json!([]);
            assert_eq!(applied(&doc, &raw), expected);
        } else {
            rejected(&doc, &raw, "payload-invalid");
        }
    }
    let mut doc = document();
    let duplicate = element(scene(&doc)).clone();
    scene_mut(&mut doc)["tracks"]["main"]["elements"]
        .as_array_mut()
        .expect("elements")
        .push(duplicate.clone());
    scene_mut(&mut doc)["tracks"]["overlay"][0]["elements"]
        .as_array_mut()
        .expect("elements")
        .push(duplicate);
    let mut expected = scene(&doc).clone();
    for item in expected["tracks"]["main"]["elements"]
        .as_array_mut()
        .expect("elements")
    {
        item["masks"][0]["params"]["inverted"] = json!(true);
    }
    assert_eq!(
        applied(
            &doc,
            &command("set-inverted", json!({"maskId":"m","inverted":true}))
        ),
        expected
    );
    scene_mut(&mut doc)["tracks"]["main"]["elements"][1]["type"] = json!("gauge");
    rejected(
        &doc,
        &command("set-inverted", json!({"maskId":"m","inverted":true})),
        "payload-invalid",
    );
    let original = document();
    let batch = json!({"kind":"timeline.batch","commandId":"mask-batch","expectedRevision":0,"sceneId":"s","payload":{"payloadVersion":1,"operations":[{"kind":"timeline.edit-mask","payload":command("set-inverted",json!({"maskId":"m","inverted":true}))["payload"].clone()},{"kind":"timeline.edit-mask","payload":command("remove",json!({"maskId":"missing"}))["payload"].clone()}]}});
    rejected(&original, &batch, "element-not-found");
}

#[tokio::test]
async fn session_apply_undo_redo_and_failed_mask_edit_preserve_full_payload() {
    let doc = document();
    let seed: ProjectDocument = serde_json::from_value(doc.clone()).expect("project seed");
    let engine = create_timeline_engine(InMemoryEngineOptions::default());
    let session = engine
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    let typed = parse_timeline_edit_command(&command(
        "set-inverted",
        json!({"maskId":"m","inverted":true}),
    ))
    .expect("mask parse");
    assert!(matches!(
        session.execute_edit(typed).await.expect("transport"),
        TimelineEditResult::Applied { .. }
    ));
    let mut expected = doc["scenes"][0]["payload"].clone();
    expected["scenePayload"]["tracks"]["main"]["elements"][0]["masks"][0]["params"]["inverted"] =
        json!(true);
    assert_eq!(
        session.snapshot().await.expect("snapshot").scenes[0].payload,
        expected
    );
    assert!(matches!(
        session.undo_edit().await.expect("undo"),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(
        session.snapshot().await.expect("snapshot").scenes[0].payload,
        doc["scenes"][0]["payload"]
    );
    assert!(matches!(
        session.redo_edit().await.expect("redo"),
        TimelineEditResult::Applied { .. }
    ));
    let before = session.snapshot().await.expect("snapshot");
    let mut missing = command("remove", json!({"maskId":"missing"}));
    missing["commandId"] = json!("missing-mask");
    missing["expectedRevision"] = json!(before.revision.counter);
    assert!(matches!(
        session
            .execute_edit(parse_timeline_edit_command(&missing).expect("parse missing"))
            .await
            .expect("transport"),
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(
        serde_json::to_value(session.snapshot().await.expect("snapshot")).expect("json"),
        serde_json::to_value(before).expect("json")
    );
}
