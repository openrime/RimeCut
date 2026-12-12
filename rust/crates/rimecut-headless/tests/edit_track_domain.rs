use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn scene() -> Value {
    json!({
        "id":"scene", "vendor":{"scene":[1,2,3]},
        "tracks":{
            "main":{"id":"main","type":"video","muted":false,"hidden":false,"elements":[],"vendor":"main"},
            "overlay":[
                {"id":"effect","type":"effect","hidden":false,"elements":[]},
                {"id":"video","type":"video","muted":false,"hidden":false,"elements":[]},
                {"id":"text","type":"text","hidden":false,"elements":[]},
                {"id":"graphic","type":"graphic","hidden":false,"vendor":{"track":true},"elements":[{"id":"gauge","type":"gauge","gaugeId":"speed","params":{"value":42},"vendor":{"preserve":true}}]}
            ],
            "audio":[{"id":"audio","type":"audio","muted":false,"elements":[]}],
            "vendor":{"opaque":true}
        }
    })
}

fn document() -> Value {
    json!({"scenes":[{"sceneId":"scene","payload":{"payloadHash":"old","scenePayload":scene()}}]})
}

fn command(kind: &str, payload: Value) -> Value {
    json!({"kind":kind,"commandId":"track-command","sceneId":"scene","expectedRevision":0,"payload":payload})
}

fn applied(document: &Value, command: &Value) -> Value {
    match execute_edit_on_document(document, command) {
        EditExecOutcome::Applied {
            scene_id,
            scene_payload,
        } => {
            assert_eq!(scene_id, "scene");
            scene_payload
        }
        other => panic!("expected applied: {other:?}"),
    }
}

fn rejected(document: &Value, command: &Value, reason: &str) {
    match execute_edit_on_document(document, command) {
        EditExecOutcome::Rejected(error) => assert_eq!(error.reason, reason, "{error:?}"),
        other => panic!("expected rejection: {other:?}"),
    }
}

fn added_track(track_type: &str) -> Value {
    match track_type {
        "video" => {
            json!({"id":"new","type":"video","name":"Video track","elements":[],"muted":false,"hidden":false})
        }
        "audio" => {
            json!({"id":"new","type":"audio","name":"Audio track","elements":[],"muted":false})
        }
        "text" => {
            json!({"id":"new","type":"text","name":"Text track","elements":[],"hidden":false})
        }
        "graphic" => {
            json!({"id":"new","type":"graphic","name":"Graphic track","elements":[],"hidden":false})
        }
        "effect" => {
            json!({"id":"new","type":"effect","name":"Effect track","elements":[],"hidden":false})
        }
        _ => unreachable!(),
    }
}

#[test]
fn default_placement_has_fixed_names_flags_and_positions_for_all_five_types() {
    let document = document();
    for (track_type, group, index) in [
        ("video", "overlay", 4),
        ("text", "overlay", 4),
        ("graphic", "overlay", 4),
        ("effect", "overlay", 0),
        ("audio", "audio", 1),
    ] {
        let mut expected = scene();
        expected["tracks"][group]
            .as_array_mut()
            .unwrap()
            .insert(index, added_track(track_type));
        assert_eq!(
            applied(
                &document,
                &command(
                    "timeline.add-track",
                    json!({"payloadVersion":1,"trackId":"new","type":track_type,"placement":"default"})
                )
            ),
            expected
        );
    }
    assert_eq!(document, self::document());
}

#[test]
fn explicit_display_index_overrides_default_and_clamps_within_each_group() {
    let document = document();
    for (track_type, group, display_index, group_index) in [
        ("video", "overlay", 0, 0),
        ("text", "overlay", 1, 1),
        ("graphic", "overlay", 2, 2),
        ("effect", "overlay", 3, 3),
        ("audio", "audio", 5, 0),
        ("audio", "audio", 6, 1),
        ("audio", "audio", 0, 0),
        ("video", "overlay", 9_007_199_254_740_991_u64, 4),
        ("audio", "audio", 9_007_199_254_740_991_u64, 1),
    ] {
        let mut expected = scene();
        let mut track = added_track(track_type);
        track["name"] = json!("Custom");
        expected["tracks"][group]
            .as_array_mut()
            .unwrap()
            .insert(group_index, track);
        assert_eq!(
            applied(
                &document,
                &command(
                    "timeline.add-track",
                    json!({"payloadVersion":1,"trackId":"new","type":track_type,"placement":"default","displayIndex":display_index,"name":"Custom"})
                )
            ),
            expected
        );
    }
}

#[test]
fn invalid_default_add_payloads_and_scene_wide_duplicate_ids_reject() {
    let document = document();
    for invalid in [
        json!(-1),
        json!(1.5),
        json!(9_007_199_254_740_992_u64),
        Value::Null,
        json!("1"),
        json!(false),
    ] {
        rejected(
            &document,
            &command(
                "timeline.add-track",
                json!({"payloadVersion":1,"trackId":"new","type":"video","placement":"default","displayIndex":invalid}),
            ),
            "payload-invalid",
        );
    }
    for patch in [
        json!({"placement":null}),
        json!({"placement":"top"}),
        json!({"type":"unknown"}),
        json!({"type":null}),
        json!({"name":null}),
        json!({"name":7}),
        json!({"payloadVersion":null}),
        json!({"payloadVersion":2}),
        json!({"trackId":""}),
        json!({"trackId":"main"}),
        json!({"trackId":"graphic"}),
        json!({"trackId":"audio"}),
    ] {
        let mut payload =
            json!({"payloadVersion":1,"trackId":"new","type":"video","placement":"default"});
        for (key, value) in patch.as_object().unwrap() {
            payload[key] = value.clone();
        }
        rejected(
            &document,
            &command("timeline.add-track", payload),
            "payload-invalid",
        );
    }
    assert_eq!(document, self::document());
}

#[test]
fn omitted_placement_retains_legacy_name_flags_and_append_path() {
    let document = document();
    for track_type in ["video", "audio", "text", "graphic", "effect", "vendor"] {
        let group = if track_type == "audio" {
            "audio"
        } else {
            "overlay"
        };
        let mut expected = scene();
        expected["tracks"][group].as_array_mut().unwrap().push(json!({"id":"new","type":track_type,"name":"Track","elements":[],"muted":false,"hidden":false}));
        assert_eq!(
            applied(
                &document,
                &command(
                    "timeline.add-track",
                    json!({"payloadVersion":1,"trackId":"new","type":track_type})
                )
            ),
            expected
        );
    }
    let mut expected = scene();
    expected["tracks"]["overlay"]
        .as_array_mut()
        .unwrap()
        .insert(
            1,
            json!({"id":"new","type":"text","name":"Track","elements":[],"hidden":false}),
        );
    assert_eq!(
        applied(
            &document,
            &command(
                "timeline.add-track",
                json!({"payloadVersion":1,"trackId":"new","type":"text","displayIndex":1})
            )
        ),
        expected
    );
}

#[test]
fn set_state_supports_every_capability_including_main_and_preserves_opaque_gauge() {
    let document = document();
    for (track_id, group, index, flags) in [
        ("main", "main", 0, json!({"muted":true,"hidden":true})),
        ("video", "overlay", 1, json!({"muted":true,"hidden":true})),
        ("text", "overlay", 2, json!({"hidden":true})),
        ("graphic", "overlay", 3, json!({"hidden":true})),
        ("effect", "overlay", 0, json!({"hidden":true})),
        ("audio", "audio", 0, json!({"muted":true})),
    ] {
        let mut payload = json!({"payloadVersion":1,"trackId":track_id});
        let mut expected = scene();
        let target = if group == "main" {
            &mut expected["tracks"][group]
        } else {
            &mut expected["tracks"][group][index]
        };
        for (key, value) in flags.as_object().unwrap() {
            payload[key] = value.clone();
            target[key] = value.clone();
        }
        assert_eq!(
            applied(&document, &command("timeline.set-track-state", payload)),
            expected
        );
    }
    assert_eq!(document, self::document());
}

#[test]
fn explicit_false_and_same_state_are_sets_not_toggles_for_bare_and_wrapped_scenes() {
    let wrapped = document();
    let bare = json!({"scenes":[{"sceneId":"scene","payload":scene()}]});
    for document in [&wrapped, &bare] {
        assert_eq!(
            applied(
                document,
                &command(
                    "timeline.set-track-state",
                    json!({"payloadVersion":1,"trackId":"main","muted":false,"hidden":false})
                )
            ),
            scene()
        );
        let mut changed = document.clone();
        let target = if changed["scenes"][0]["payload"]
            .get("scenePayload")
            .is_some()
        {
            &mut changed["scenes"][0]["payload"]["scenePayload"]
        } else {
            &mut changed["scenes"][0]["payload"]
        };
        target["tracks"]["main"]["muted"] = json!(true);
        target["tracks"]["main"]["hidden"] = json!(true);
        assert_eq!(
            applied(
                &changed,
                &command(
                    "timeline.set-track-state",
                    json!({"payloadVersion":1,"trackId":"main","muted":false,"hidden":false})
                )
            ),
            scene()
        );
    }
}

#[test]
fn set_state_payload_is_strict_and_unsupported_flags_reject_atomically() {
    let document = document();
    for payload in [
        json!({"payloadVersion":1,"trackId":"main"}),
        json!({"payloadVersion":1,"trackId":"main","muted":null}),
        json!({"payloadVersion":1,"trackId":"main","hidden":null,"muted":true}),
        json!({"payloadVersion":1,"trackId":"main","muted":"true"}),
        json!({"payloadVersion":1,"trackId":"main","hidden":0}),
        json!({"payloadVersion":1,"trackId":"main","hidden":true,"extra":false}),
        json!({"payloadVersion":null,"trackId":"main","hidden":true}),
        json!({"payloadVersion":2,"trackId":"main","hidden":true}),
        json!({"trackId":"main","hidden":true}),
        json!({"payloadVersion":1,"trackId":"","hidden":true}),
        json!({"payloadVersion":1,"trackId":null,"hidden":true}),
        json!({"payloadVersion":1,"hidden":true}),
        json!({"payloadVersion":1,"trackId":"audio","muted":true,"hidden":false}),
        json!({"payloadVersion":1,"trackId":"text","muted":false,"hidden":true}),
        json!({"payloadVersion":1,"trackId":"graphic","muted":true}),
        json!({"payloadVersion":1,"trackId":"effect","muted":true}),
        Value::Null,
    ] {
        rejected(
            &document,
            &command("timeline.set-track-state", payload),
            "payload-invalid",
        );
        assert_eq!(document, self::document());
    }
    let mut unknown = document.clone();
    unknown["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["type"] =
        json!("vendor");
    rejected(
        &unknown,
        &command(
            "timeline.set-track-state",
            json!({"payloadVersion":1,"trackId":"effect","hidden":true}),
        ),
        "payload-invalid",
    );
    rejected(
        &document,
        &command(
            "timeline.set-track-state",
            json!({"payloadVersion":1,"trackId":"missing","hidden":true}),
        ),
        "element-not-found",
    );
    let mut missing_scene = command(
        "timeline.set-track-state",
        json!({"payloadVersion":1,"trackId":"main","hidden":true}),
    );
    missing_scene["sceneId"] = json!("missing");
    rejected(&document, &missing_scene, "scene-not-found");
}

#[test]
fn main_track_removal_remains_protected() {
    let document = document();
    rejected(
        &document,
        &command(
            "timeline.remove-track",
            json!({"payloadVersion":1,"trackId":"main"}),
        ),
        "element-not-found",
    );
    assert_eq!(document, self::document());
}

#[test]
fn batch_accepts_track_state_and_default_add_but_late_failure_publishes_nothing() {
    let document = document();
    let operations = json!([
        {"kind":"timeline.add-track","payload":{"payloadVersion":1,"trackId":"new","type":"graphic","placement":"default"}},
        {"kind":"timeline.set-track-state","payload":{"payloadVersion":1,"trackId":"new","hidden":true}},
        {"kind":"timeline.set-track-state","payload":{"payloadVersion":1,"trackId":"main","muted":true}}
    ]);
    let mut expected = scene();
    let mut new = added_track("graphic");
    new["hidden"] = json!(true);
    expected["tracks"]["overlay"]
        .as_array_mut()
        .unwrap()
        .push(new);
    expected["tracks"]["main"]["muted"] = json!(true);
    assert_eq!(
        applied(
            &document,
            &command(
                "timeline.batch",
                json!({"payloadVersion":1,"operations":operations})
            )
        ),
        expected
    );
    for failing in [
        json!({"kind":"timeline.set-track-state","payload":{"payloadVersion":1,"trackId":"audio","muted":true,"hidden":true}}),
        json!({"kind":"timeline.set-track-state","payload":{"payloadVersion":1,"trackId":"missing","hidden":true}}),
        json!({"kind":"timeline.add-track","payload":{"payloadVersion":1,"trackId":"bad","type":"video","placement":"default","displayIndex":-1}}),
    ] {
        let mut late_failure = operations.clone();
        late_failure.as_array_mut().unwrap().push(failing);
        let result = execute_edit_on_document(
            &document,
            &command(
                "timeline.batch",
                json!({"payloadVersion":1,"operations":late_failure}),
            ),
        );
        assert!(matches!(result, EditExecOutcome::Rejected(_)));
        assert_eq!(document, self::document());
    }
}
