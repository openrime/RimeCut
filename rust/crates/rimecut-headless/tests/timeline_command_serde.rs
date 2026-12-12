//! TimelineEditCommand serde conformance (Task 0.2).
//!
//! Shares `packages/api/__tests__/fixtures/timeline-command.golden.json`
//! with the TS twin `timeline-command-serde.test.ts`: every case must
//! round-trip through serde_json byte-identically (canonical comparison)
//! and reject cases must reject. Drift between the TS and Rust protocol
//! mirrors fails here or in the TS twin — never silently.

use rimecut_headless::{
    canonical_json_string, parse_timeline_edit_command, RippleGapPolicy, TimelineEditCommand,
    TIMELINE_COMMAND_PAYLOAD_VERSION, TIMELINE_COMMAND_PROTOCOL_VERSION,
};
use serde_json::Value;

fn fixture() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/timeline-command.golden.json"
    );
    let raw = std::fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("read fixture {path}: {error}"));
    serde_json::from_str(&raw).unwrap_or_else(|error| panic!("parse fixture: {error}"))
}

#[test]
fn protocol_version_is_1_21_0_for_element_command() {
    assert_eq!(TIMELINE_COMMAND_PROTOCOL_VERSION, "1.21.0");
    assert_eq!(TIMELINE_COMMAND_PAYLOAD_VERSION, 1);
    assert_eq!(
        fixture()["protocolVersion"].as_str(),
        Some(TIMELINE_COMMAND_PROTOCOL_VERSION)
    );
}

#[test]
fn golden_cases_round_trip_or_reject() {
    let binding = fixture();
    let cases = binding["cases"].as_array().expect("cases array");
    assert!(!cases.is_empty(), "fixture must carry cases");
    for case in cases {
        let name = case["name"].as_str().unwrap_or_default();
        let command = &case["command"];
        let parsed: Result<TimelineEditCommand, _> = serde_json::from_value(command.clone());
        if case.get("expectReject").and_then(Value::as_bool) == Some(true) {
            assert!(
                parsed.is_err(),
                "case {name}: expected strict rejection, got {parsed:?}"
            );
        } else {
            let parsed = parsed.unwrap_or_else(|error| panic!("case {name}: {error}"));
            // Round-trip: re-serialising the parsed command reproduces
            // the identical canonical form of the fixture input.
            let round_tripped = serde_json::to_value(&parsed).expect("serialise");
            assert_eq!(
                canonical_json_string(&round_tripped),
                canonical_json_string(command),
                "case {name}: canonical round-trip drifted"
            );
        }
    }
}

#[test]
fn unknown_kind_is_rejected() {
    let raw = serde_json::json!({
        "kind": "timeline.warp",
        "commandId": "x",
        "expectedRevision": 1,
        "sceneId": "s",
        "payload": { "payloadVersion": 1 }
    });
    assert!(serde_json::from_value::<TimelineEditCommand>(raw).is_err());
}

#[test]
fn missing_scene_id_is_rejected() {
    let raw = serde_json::json!({
        "kind": "timeline.delete",
        "commandId": "x",
        "expectedRevision": 1,
        "payload": { "payloadVersion": 1, "elementId": "e" }
    });
    assert!(serde_json::from_value::<TimelineEditCommand>(raw).is_err());
}

#[test]
fn wrong_payload_version_is_rejected() {
    let raw = serde_json::json!({
        "kind": "timeline.delete",
        "commandId": "x",
        "expectedRevision": 1,
        "sceneId": "s",
        "payload": { "payloadVersion": 2, "elementId": "e" }
    });
    assert!(serde_json::from_value::<TimelineEditCommand>(raw).is_err());
}

#[test]
fn negative_ticks_are_rejected() {
    let raw = serde_json::json!({
        "kind": "timeline.trim",
        "commandId": "x",
        "expectedRevision": 1,
        "sceneId": "s",
        "payload": { "payloadVersion": 1, "elementId": "e", "duration": -5 }
    });
    assert!(serde_json::from_value::<TimelineEditCommand>(raw).is_err());
}

#[test]
fn accessors_expose_envelope_fields() {
    let raw = serde_json::json!({
        "kind": "timeline.trim",
        "commandId": "cmd-a",
        "expectedRevision": 7,
        "sceneId": "scene-main",
        "payload": { "payloadVersion": 1, "elementId": "e", "duration": 90_000 }
    });
    let parsed: TimelineEditCommand = serde_json::from_value(raw).expect("valid trim command");
    assert_eq!(parsed.kind_tag(), "timeline.trim");
    assert_eq!(parsed.command_id(), "cmd-a");
    assert_eq!(parsed.expected_revision(), 7);
    assert_eq!(parsed.scene_id(), "scene-main");
}

#[test]
fn trim_ripple_policy_is_optional_and_strict() {
    let close = serde_json::json!({
        "kind": "timeline.trim",
        "commandId": "cmd-close",
        "expectedRevision": 7,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "elementId": "e",
            "duration": 90_000,
            "ripplePolicy": "close"
        }
    });
    let parsed = parse_timeline_edit_command(&close).expect("close policy parses");
    assert_eq!(
        serde_json::to_value(&parsed).expect("serialize")["payload"]["ripplePolicy"],
        serde_json::json!("close")
    );
    match parsed {
        TimelineEditCommand::Trim { payload, .. } => {
            assert_eq!(payload.ripple_policy, Some(RippleGapPolicy::Close));
        }
        other => panic!("expected trim, got {}", other.kind_tag()),
    }

    let mut absent = close.clone();
    absent["payload"]
        .as_object_mut()
        .expect("payload")
        .remove("ripplePolicy");
    let parsed = parse_timeline_edit_command(&absent).expect("omitted policy parses");
    match parsed {
        TimelineEditCommand::Trim { payload, .. } => {
            assert_eq!(payload.ripple_policy, None);
        }
        other => panic!("expected trim, got {}", other.kind_tag()),
    }

    let mut invalid = close;
    invalid["payload"]["ripplePolicy"] = serde_json::json!("compress");
    assert!(
        parse_timeline_edit_command(&invalid).is_none(),
        "unknown ripple policy must be rejected at the strict parse boundary"
    );
    invalid["payload"]["ripplePolicy"] = serde_json::Value::Null;
    assert!(
        parse_timeline_edit_command(&invalid).is_none(),
        "a supplied ripple policy must be an enum value, not null"
    );
}

#[test]
fn move_ripple_policy_is_optional_and_strict() {
    let close = serde_json::json!({
        "kind": "timeline.move",
        "commandId": "cmd-move-close",
        "expectedRevision": 7,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "elementId": "e",
            "toTrackId": "track-video-1",
            "ripplePolicy": "close"
        }
    });
    let parsed = parse_timeline_edit_command(&close).expect("close policy parses");
    match parsed {
        TimelineEditCommand::Move { payload, .. } => {
            assert_eq!(payload.ripple_policy, Some(RippleGapPolicy::Close));
        }
        other => panic!("expected move, got {}", other.kind_tag()),
    }

    let mut absent = close.clone();
    absent["payload"]
        .as_object_mut()
        .expect("payload")
        .remove("ripplePolicy");
    let parsed = parse_timeline_edit_command(&absent).expect("omitted policy parses");
    match parsed {
        TimelineEditCommand::Move { payload, .. } => {
            assert_eq!(payload.ripple_policy, None);
        }
        other => panic!("expected move, got {}", other.kind_tag()),
    }

    let mut invalid = close;
    invalid["payload"]["ripplePolicy"] = serde_json::json!("compress");
    assert!(parse_timeline_edit_command(&invalid).is_none());
    invalid["payload"]["ripplePolicy"] = Value::Null;
    assert!(parse_timeline_edit_command(&invalid).is_none());
}

#[test]
fn parse_timeline_edit_command_accepts_valid_json() {
    let raw = serde_json::json!({
        "kind": "timeline.delete",
        "commandId": "cmd-d",
        "expectedRevision": 2,
        "sceneId": "s",
        "payload": { "payloadVersion": 1, "elementId": "e" }
    });
    let parsed = parse_timeline_edit_command(&raw).expect("valid command");
    assert_eq!(parsed.command_id(), "cmd-d");
    assert!(parse_timeline_edit_command(&serde_json::json!({ "kind": 5 })).is_none());
}

#[test]
fn batch_operations_are_strict_and_expose_outer_accessors() {
    let batch = serde_json::json!({
        "kind": "timeline.batch",
        "commandId": "cmd-batch",
        "expectedRevision": 7,
        "sceneId": "scene-main",
        "mergeKey": "gesture-9",
        "payload": {
            "payloadVersion": 1,
            "operations": [{
                "kind": "timeline.trim",
                "payload": {
                    "payloadVersion": 1,
                    "elementId": "e",
                    "duration": 90_000
                }
            }]
        }
    });
    let parsed = parse_timeline_edit_command(&batch).expect("valid batch command");
    assert_eq!(parsed.kind_tag(), "timeline.batch");
    assert_eq!(parsed.command_id(), "cmd-batch");
    assert_eq!(parsed.expected_revision(), 7);
    assert_eq!(parsed.scene_id(), "scene-main");
    assert_eq!(parsed.merge_key(), Some("gesture-9"));

    let mut unknown_operation = batch.clone();
    unknown_operation["payload"]["operations"][0]["kind"] = serde_json::json!("timeline.warp");
    assert!(parse_timeline_edit_command(&unknown_operation).is_none());

    let mut unknown_payload_field = batch.clone();
    unknown_payload_field["payload"]["operations"][0]["payload"]["extra"] = serde_json::json!(true);
    assert!(parse_timeline_edit_command(&unknown_payload_field).is_none());

    let mut nested = batch;
    nested["payload"]["operations"][0]["kind"] = serde_json::json!("timeline.batch");
    nested["payload"]["operations"][0]["payload"] = serde_json::json!({
        "payloadVersion": 1,
        "operations": []
    });
    assert!(parse_timeline_edit_command(&nested).is_none());
}
fn bookmark_command(payload: Value) -> Value {
    serde_json::json!({
        "kind": "timeline.edit-bookmark",
        "commandId": "bookmark-command",
        "expectedRevision": 3,
        "sceneId": "scene-main",
        "mergeKey": "bookmark-drag",
        "payload": payload,
    })
}

#[test]
fn edit_bookmark_payload_enforces_action_conditionals_and_safe_ticks() {
    let valid = bookmark_command(serde_json::json!({
        "payloadVersion": 1,
        "action": "update",
        "time": 9_007_199_254_740_991i64,
        "updates": { "note": null, "color": "#ff0000", "duration": null },
    }));
    let parsed = parse_timeline_edit_command(&valid).expect("valid clearing update");
    assert_eq!(parsed.kind_tag(), "timeline.edit-bookmark");
    assert_eq!(parsed.command_id(), "bookmark-command");
    assert_eq!(parsed.expected_revision(), 3);
    assert_eq!(parsed.scene_id(), "scene-main");
    assert_eq!(parsed.merge_key(), Some("bookmark-drag"));
    assert!(parsed.records_history());

    let mut no_history = valid.clone();
    no_history["recordHistory"] = serde_json::json!(false);
    assert!(!parse_timeline_edit_command(&no_history)
        .expect("valid history override")
        .records_history());

    for (name, payload) in [
        (
            "toggle cannot carry updates",
            serde_json::json!({ "payloadVersion": 1, "action": "toggle", "time": 1, "updates": {} }),
        ),
        (
            "remove cannot carry destination",
            serde_json::json!({ "payloadVersion": 1, "action": "remove", "time": 1, "toTime": 2 }),
        ),
        (
            "update requires updates",
            serde_json::json!({ "payloadVersion": 1, "action": "update", "time": 1 }),
        ),
        (
            "update forbids destination",
            serde_json::json!({ "payloadVersion": 1, "action": "update", "time": 1, "updates": {}, "toTime": 2 }),
        ),
        (
            "move requires destination",
            serde_json::json!({ "payloadVersion": 1, "action": "move", "time": 1 }),
        ),
        (
            "move forbids updates",
            serde_json::json!({ "payloadVersion": 1, "action": "move", "time": 1, "toTime": 2, "updates": {} }),
        ),
        (
            "null snap rejected",
            serde_json::json!({ "payloadVersion": 1, "action": "toggle", "time": 1, "snapToFrame": null }),
        ),
        (
            "nonboolean snap rejected",
            serde_json::json!({ "payloadVersion": 1, "action": "toggle", "time": 1, "snapToFrame": "yes" }),
        ),
        (
            "null destination rejected",
            serde_json::json!({ "payloadVersion": 1, "action": "move", "time": 1, "toTime": null }),
        ),
        (
            "unsafe source tick rejected",
            serde_json::json!({ "payloadVersion": 1, "action": "toggle", "time": 9_007_199_254_740_992i64 }),
        ),
        (
            "unsafe destination tick rejected",
            serde_json::json!({ "payloadVersion": 1, "action": "move", "time": 1, "toTime": 9_007_199_254_740_992i64 }),
        ),
        (
            "unknown update field rejected",
            serde_json::json!({ "payloadVersion": 1, "action": "update", "time": 1, "updates": { "label": "drift" } }),
        ),
        (
            "invalid update value rejected",
            serde_json::json!({ "payloadVersion": 1, "action": "update", "time": 1, "updates": { "note": 1 } }),
        ),
        (
            "unknown payload field rejected",
            serde_json::json!({ "payloadVersion": 1, "action": "toggle", "time": 1, "extra": true }),
        ),
    ] {
        assert!(
            parse_timeline_edit_command(&bookmark_command(payload)).is_none(),
            "{name}"
        );
    }
}

#[test]
fn edit_bookmark_is_valid_in_atomic_batch() {
    let command = serde_json::json!({
        "kind": "timeline.batch",
        "commandId": "bookmark-batch",
        "expectedRevision": 1,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "operations": [{
                "kind": "timeline.edit-bookmark",
                "payload": { "payloadVersion": 1, "action": "move", "time": 12, "toTime": 20 }
            }]
        }
    });
    assert!(parse_timeline_edit_command(&command).is_some());
}

fn boundary_fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../packages/api/__tests__/fixtures/timeline-command-boundary.json"
    ))
    .expect("shared boundary fixture")
}

fn boundary_command(fixture: &Value, kind: &str) -> Value {
    let mut command = fixture["envelope"].clone();
    command["kind"] = serde_json::json!(kind);
    command["payload"] = fixture["payloads"][kind].clone();
    command
}

fn boundary_mutation(fixture: &Value, mutation: &Value) -> Value {
    let mut command = boundary_command(fixture, mutation["kind"].as_str().unwrap());
    let path = mutation["path"].as_array().expect("mutation path");
    let (key, parents) = path.split_last().expect("non-empty mutation path");
    let mut parent = &mut command;
    for segment in parents {
        parent = parent
            .get_mut(segment.as_str().unwrap())
            .expect("fixture path exists");
    }
    let object = parent.as_object_mut().expect("object mutation target");
    let key = key.as_str().unwrap();
    if mutation["omit"].as_bool() == Some(true) {
        object.remove(key);
    } else {
        object.insert(key.into(), mutation["value"].clone());
    }
    command
}

#[test]
fn shared_structural_boundaries_cover_all_leaf_and_batch_kinds() {
    let fixture = boundary_fixture();
    let payloads = fixture["payloads"].as_object().unwrap();
    for kind in payloads.keys() {
        let command = boundary_command(&fixture, kind);
        let parsed = parse_timeline_edit_command(&command).expect("valid base command");
        assert_eq!(
            canonical_json_string(&serde_json::to_value(parsed).unwrap()),
            canonical_json_string(&command),
            "wire content changed for {kind}"
        );
        for field in fixture["requiredPayloadFields"][kind].as_array().unwrap() {
            let mutation = serde_json::json!({
                "kind": kind, "path": ["payload", field], "omit": true,
            });
            assert!(
                parse_timeline_edit_command(&boundary_mutation(&fixture, &mutation)).is_none(),
                "required payload field accepted when absent for {kind}: {field}"
            );
        }
        for mutation in [
            serde_json::json!({ "kind": kind, "path": ["extra"], "value": true }),
            serde_json::json!({ "kind": kind, "path": ["payload", "extra"], "value": true }),
            serde_json::json!({ "kind": kind, "path": ["payload", "payloadVersion"], "value": 2 }),
            serde_json::json!({ "kind": kind, "path": ["payload", "payloadVersion"], "omit": true }),
        ] {
            assert!(
                parse_timeline_edit_command(&boundary_mutation(&fixture, &mutation)).is_none(),
                "malformed envelope/payload accepted for {kind}: {mutation}"
            );
        }
    }
}

#[test]
fn shared_malformed_commands_reject_and_opaque_values_round_trip() {
    let fixture = boundary_fixture();
    for entry in fixture["reject"].as_array().unwrap() {
        let command = boundary_mutation(&fixture, entry);
        assert!(
            parse_timeline_edit_command(&command).is_none(),
            "must reject {}",
            entry["name"]
        );
        assert!(serde_json::from_value::<TimelineEditCommand>(command).is_err());
    }
    for entry in fixture["accept"].as_array().unwrap() {
        let command = boundary_mutation(&fixture, entry);
        let parsed = parse_timeline_edit_command(&command)
            .unwrap_or_else(|| panic!("must accept {}", entry["name"]));
        assert_eq!(
            canonical_json_string(&serde_json::to_value(parsed).unwrap()),
            canonical_json_string(&command),
            "opaque content changed for {}",
            entry["name"]
        );
    }
}

#[test]
fn atomic_move_options_are_strict_and_round_trip() {
    use rimecut_headless::{TimelineAddTrackPayload, TimelineBatchPayload, TimelineMovePayload};
    use serde_json::json;
    let batch =
        json!({"payloadVersion":1,"operations":[],"ripplePolicy":"close","pruneEmptyTracks":true});
    assert_eq!(
        serde_json::to_value(
            serde_json::from_value::<TimelineBatchPayload>(batch.clone()).unwrap()
        )
        .unwrap(),
        batch
    );
    for (field, invalid) in [
        ("ripplePolicy", json!(null)),
        ("ripplePolicy", json!("invalid")),
        ("pruneEmptyTracks", json!(null)),
        ("pruneEmptyTracks", json!(0)),
    ] {
        let mut value = batch.clone();
        value[field] = invalid;
        assert!(serde_json::from_value::<TimelineBatchPayload>(value).is_err());
    }
    for invalid in [json!(null), json!(""), json!(0)] {
        assert!(serde_json::from_value::<TimelineMovePayload>(
            json!({"payloadVersion":1,"elementId":"a","toTrackId":"b","sourceTrackId":invalid})
        )
        .is_err());
    }
    for invalid in [
        json!(null),
        json!(-1),
        json!(1.5),
        json!(9_007_199_254_740_992_u64),
    ] {
        assert!(serde_json::from_value::<TimelineAddTrackPayload>(
            json!({"payloadVersion":1,"type":"video","trackId":"v","displayIndex":invalid})
        )
        .is_err());
    }
    let safe_index = json!({"payloadVersion":1,"type":"video","trackId":"v","displayIndex":9_007_199_254_740_991_u64});
    assert!(serde_json::from_value::<TimelineAddTrackPayload>(safe_index).is_ok());
}

#[test]
fn split_intent_optional_fields_are_strict_and_round_trip() {
    let base = serde_json::json!({"kind":"timeline.split","commandId":"split-intent","sceneId":"scene-main","expectedRevision":0,"payload":{"payloadVersion":1,"elementId":"left","splitAtTime":120_000,"sourceTrackId":"main","rightElementId":"right","retainSide":"both"}});
    for side in ["both", "left", "right"] {
        let mut value = base.clone();
        value["payload"]["retainSide"] = serde_json::json!(side);
        let parsed = parse_timeline_edit_command(&value).expect("valid split intent");
        assert_eq!(serde_json::to_value(parsed).expect("serialize"), value);
    }
    for (field, invalid) in [
        ("sourceTrackId", Value::Null),
        ("rightElementId", Value::Null),
        ("rightElementId", serde_json::json!("")),
        ("retainSide", Value::Null),
        ("retainSide", serde_json::json!("middle")),
    ] {
        let mut value = base.clone();
        value["payload"][field] = invalid;
        assert!(
            parse_timeline_edit_command(&value).is_none(),
            "invalid {field}"
        );
    }
}

#[test]
fn delete_intent_optional_fields_are_strict_and_round_trip() {
    for kind in ["timeline.delete", "timeline.ripple-delete"] {
        let mut base = serde_json::json!({"kind":kind,"commandId":"delete-intent","sceneId":"s","expectedRevision":0,"payload":{"payloadVersion":1,"elementId":"element","sourceTrackId":"track","removeConnectedTransitions":true}});
        if kind == "timeline.ripple-delete" {
            base["payload"]["gapPolicy"] = serde_json::json!("close");
        }
        let parsed = parse_timeline_edit_command(&base).expect("valid delete intent");
        assert_eq!(serde_json::to_value(parsed).expect("serialize"), base);
        for (field, value) in [
            ("sourceTrackId", Value::Null),
            ("sourceTrackId", serde_json::json!("")),
            ("removeConnectedTransitions", Value::Null),
            ("removeConnectedTransitions", serde_json::json!("true")),
        ] {
            let mut invalid = base.clone();
            invalid["payload"][field] = value;
            assert!(
                parse_timeline_edit_command(&invalid).is_none(),
                "invalid {kind}/{field}"
            );
        }
    }
}

#[test]
fn rich_insert_intent_round_trips_and_rejects_incomplete_or_invalid_data() {
    let element = serde_json::json!({"id":"clip","type":"video","name":"Clip","mediaId":"m","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"params":{"a":1,"b":true}});
    let mut data = element.clone();
    data["opaque"] = serde_json::json!({"keep":[1,2]});
    let base = serde_json::json!({"kind":"timeline.insert","commandId":"rich-insert","expectedRevision":0,"sceneId":"s","payload":{"payloadVersion":1,"element":element,"elementData":data,"placement":{"mode":"auto","newTrackId":"new"},"mediaMetadata":{"width":320,"height":180,"fps":30},"insertionDefaults":{"canvasSize":{"width":640,"height":360},"params":{"supplied":true}}}});
    let parsed = parse_timeline_edit_command(&base).expect("valid rich insert");
    assert_eq!(
        rimecut_timeline::payload::canonical_json_string(
            &serde_json::to_value(parsed).expect("serialize")
        ),
        rimecut_timeline::payload::canonical_json_string(&base)
    );
    for field in [
        "placement",
        "elementData",
        "mediaMetadata",
        "insertionDefaults",
    ] {
        let mut invalid = base.clone();
        invalid["payload"][field] = Value::Null;
        assert!(
            parse_timeline_edit_command(&invalid).is_none(),
            "null {field}"
        );
    }
    for field in ["trackId", "beforeElementId"] {
        let mut invalid = base.clone();
        invalid["payload"][field] = serde_json::json!("main");
        assert!(
            parse_timeline_edit_command(&invalid).is_none(),
            "hybrid {field}"
        );
    }
    let mut invalid = base.clone();
    invalid["payload"]["elementData"]["id"] = serde_json::json!("different");
    assert!(parse_timeline_edit_command(&invalid).is_none());
    let mut invalid = base.clone();
    invalid["payload"]["mediaMetadata"]["width"] = serde_json::json!(0);
    assert!(parse_timeline_edit_command(&invalid).is_none());
    let mut invalid = base;
    invalid["payload"]["placement"] =
        serde_json::json!({"mode":"auto","newTrackId":"new","extra":true});
    assert!(parse_timeline_edit_command(&invalid).is_none());
}

#[test]
fn set_params_legacy_mode_is_omitted_and_preserves_round_trip() {
    let command = serde_json::json!({
        "kind": "timeline.set-params",
        "commandId": "params-legacy",
        "expectedRevision": 0,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "elementId": "element",
            "params": {"opacity": 0.5, "removed": null}
        }
    });
    let parsed = parse_timeline_edit_command(&command).expect("legacy params parses");
    assert!(parsed.records_history());
    match &parsed {
        TimelineEditCommand::SetParams { payload, .. } => {
            assert_eq!(payload.mode, None);
            assert_eq!(payload.source_track_id, None);
        }
        other => panic!("expected set-params, got {}", other.kind_tag()),
    }
    assert_eq!(serde_json::to_value(parsed).expect("serialize"), command);
}

#[test]
fn set_params_modes_and_source_guard_round_trip() {
    for mode in ["merge", "replace"] {
        let command = serde_json::json!({
            "kind": "timeline.set-params",
            "commandId": "params-guarded",
            "expectedRevision": 0,
            "sceneId": "scene-main",
            "payload": {
                "payloadVersion": 1,
                "elementId": "element",
                "sourceTrackId": "track-main",
                "mode": mode,
                "params": {"enabled": true, "label": "text", "removed": null}
            }
        });
        let parsed = parse_timeline_edit_command(&command).expect("guarded params parses");
        assert_eq!(serde_json::to_value(parsed).expect("serialize"), command);
    }
}

#[test]
fn set_params_mode_and_source_guard_are_strict() {
    let command = serde_json::json!({
        "kind": "timeline.set-params",
        "commandId": "params-strict",
        "expectedRevision": 0,
        "sceneId": "scene-main",
        "payload": {"payloadVersion": 1, "elementId": "element", "params": {}}
    });
    for (field, invalid) in [
        ("mode", Value::Null),
        ("mode", serde_json::json!("invalid")),
        ("mode", serde_json::json!("Replace")),
        ("mode", serde_json::json!(true)),
        ("sourceTrackId", Value::Null),
        ("sourceTrackId", serde_json::json!("")),
        ("sourceTrackId", serde_json::json!(false)),
    ] {
        let mut invalid_command = command.clone();
        invalid_command["payload"][field] = invalid;
        assert!(
            parse_timeline_edit_command(&invalid_command).is_none(),
            "invalid {field}"
        );
        assert!(serde_json::from_value::<TimelineEditCommand>(invalid_command).is_err());
    }
}

fn movement_command(action: Value) -> Value {
    let mut payload = serde_json::json!({
        "payloadVersion": 1, "sourceTrackId": "main", "elementId": "clip",
        "movementId": "movement-1"
    });
    payload
        .as_object_mut()
        .unwrap()
        .extend(action.as_object().unwrap().clone());
    serde_json::json!({
        "kind": "timeline.edit-movement", "commandId": "movement-serde",
        "expectedRevision": 0, "sceneId": "scene-main", "payload": payload
    })
}

#[test]
fn movement_actions_round_trip_and_required_nullable_easing_is_strict() {
    for action in [
        serde_json::json!({"action": "apply-preset", "startTime": 0, "preset": {
            "id": "custom", "label": "", "duration": 100,
            "channels": {}, "params": {}, "relativeChannels": ["future", "future"]
        }}),
        serde_json::json!({"action": "update-range", "startTime": 0.5, "duration": 100}),
        serde_json::json!({"action": "set-fov-endpoints", "startFov": 75, "endFov": 90}),
        serde_json::json!({"action": "set-channel-curve", "propertyPath": "camera.fov", "segmentIndex": 0, "easing": [0.25, -1, 0.75, 2]}),
        serde_json::json!({"action": "set-transition-easing", "easing": [0.25, -1, 0.75, 2]}),
        serde_json::json!({"action": "remove"}),
    ] {
        let command = movement_command(action);
        let parsed: TimelineEditCommand =
            serde_json::from_value(command.clone()).expect("direct movement serde");
        assert_eq!(
            canonical_json_string(&serde_json::to_value(parsed).unwrap()),
            canonical_json_string(&command)
        );
        assert!(parse_timeline_edit_command(&command).is_some());
        let action = command["payload"]["action"].as_str().unwrap();
        if action == "set-channel-curve" || action == "set-transition-easing" {
            let mut clear = command.clone();
            clear["payload"]["easing"] = Value::Null;
            let parsed: TimelineEditCommand =
                serde_json::from_value(clear.clone()).expect("explicit null clears easing");
            let serialized = serde_json::to_value(parsed).unwrap();
            assert!(serialized["payload"]
                .as_object()
                .unwrap()
                .contains_key("easing"));
            assert_eq!(serialized["payload"]["easing"], Value::Null);
            assert_eq!(serialized, clear);
            assert!(parse_timeline_edit_command(&clear).is_some());
            clear["payload"].as_object_mut().unwrap().remove("easing");
            assert!(serde_json::from_value::<TimelineEditCommand>(clear.clone()).is_err());
            assert!(parse_timeline_edit_command(&clear).is_none());
        }
    }
}

#[test]
fn movement_preset_key_null_easing_is_rejected() {
    let command = movement_command(serde_json::json!({
        "action": "apply-preset", "startTime": 0,
        "preset": {"id": "custom", "label": "", "duration": 100,
            "channels": {"camera.fov": [{"time": 0, "value": 75, "easing": null}]},
            "params": {}}
    }));
    assert!(serde_json::from_value::<TimelineEditCommand>(command.clone()).is_err());
    assert!(parse_timeline_edit_command(&command).is_none());
}

#[test]
fn record_history_is_optional_strict_and_round_trips_for_every_command_kind() {
    let fixture = fixture();
    let mut kinds = std::collections::BTreeSet::new();
    let mut commands: Vec<Value> = fixture["cases"]
        .as_array()
        .expect("cases array")
        .iter()
        .filter(|case| case.get("expectReject").and_then(Value::as_bool) != Some(true))
        .map(|case| case["command"].clone())
        .collect();
    // The golden fixture predates these envelope variants.
    for (kind, payload) in [
        (
            "timeline.remove-track",
            serde_json::json!({"payloadVersion": 1, "trackId": "track"}),
        ),
        (
            "timeline.set-track-state",
            serde_json::json!({"payloadVersion": 1, "trackId": "track", "muted": false}),
        ),
        (
            "timeline.remove-effect",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "effectId": "effect"}),
        ),
        (
            "timeline.remove-mask",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "maskId": "mask"}),
        ),
        (
            "timeline.remove-animation",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "propertyPath": "opacity"}),
        ),
        (
            "timeline.set-params",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "params": {}}),
        ),
        (
            "timeline.set-element-state",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "hidden": true}),
        ),
        (
            "timeline.toggle-source-audio",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "sourceTrackId": "video", "audioElementId": "audio", "newTrackId": "audio-track", "mediaAvailable": true}),
        ),
        (
            "timeline.edit-effect",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "sourceTrackId": "video", "action": "set-enabled", "effectId": "effect", "enabled": false}),
        ),
        (
            "timeline.edit-bookmark",
            serde_json::json!({"payloadVersion": 1, "action": "toggle", "time": 1}),
        ),
        (
            "timeline.batch",
            serde_json::json!({"payloadVersion": 1, "operations": [{"kind": "timeline.set-params", "payload": {"payloadVersion": 1, "elementId": "element", "params": {}}}]}),
        ),
    ] {
        commands.push(serde_json::json!({
            "kind": kind,
            "commandId": "history-flag",
            "expectedRevision": 0,
            "sceneId": "scene-main",
            "payload": payload
        }));
    }
    for mut command in commands {
        command
            .as_object_mut()
            .expect("command object")
            .remove("recordHistory");
        let parsed = parse_timeline_edit_command(&command).expect("legacy envelope parses");
        kinds.insert(parsed.kind_tag());
        assert!(
            parsed.records_history(),
            "omission defaults to recording history"
        );
        assert_eq!(
            rimecut_headless::canonical_json_string(
                &serde_json::to_value(parsed).expect("serialize")
            ),
            rimecut_headless::canonical_json_string(&command)
        );
        for flag in [true, false] {
            command["recordHistory"] = serde_json::json!(flag);
            let parsed = parse_timeline_edit_command(&command).expect("boolean flag parses");
            assert_eq!(parsed.records_history(), flag);
            assert_eq!(
                rimecut_headless::canonical_json_string(
                    &serde_json::to_value(parsed).expect("serialize")
                ),
                rimecut_headless::canonical_json_string(&command)
            );
        }
        for invalid in [
            Value::Null,
            serde_json::json!(0),
            serde_json::json!("false"),
        ] {
            command["recordHistory"] = invalid;
            assert!(parse_timeline_edit_command(&command).is_none());
            assert!(serde_json::from_value::<TimelineEditCommand>(command.clone()).is_err());
        }
    }
}

#[test]
fn set_track_state_round_trips_explicit_flags_and_envelope() {
    for flags in [
        serde_json::json!({"muted": false}),
        serde_json::json!({"hidden": true}),
        serde_json::json!({"muted": true, "hidden": false}),
    ] {
        let mut payload = serde_json::json!({"payloadVersion": 1, "trackId": "main"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(flags.as_object().unwrap().clone());
        let command = serde_json::json!({
            "kind": "timeline.set-track-state", "commandId": "track-state",
            "expectedRevision": 7, "sceneId": "scene-main", "payload": payload,
            "mergeKey": "track-gesture", "recordHistory": false
        });
        let parsed = parse_timeline_edit_command(&command).expect("explicit track flags parse");
        assert_eq!(parsed.kind_tag(), "timeline.set-track-state");
        assert_eq!(parsed.command_id(), "track-state");
        assert_eq!(parsed.expected_revision(), 7);
        assert_eq!(parsed.scene_id(), "scene-main");
        assert_eq!(parsed.merge_key(), Some("track-gesture"));
        assert!(!parsed.records_history());
        match &parsed {
            TimelineEditCommand::SetTrackState { payload, .. } => {
                assert_eq!(payload.track_id, "main");
                assert_eq!(payload.muted, flags.get("muted").and_then(Value::as_bool));
                assert_eq!(payload.hidden, flags.get("hidden").and_then(Value::as_bool));
            }
            other => panic!("expected set-track-state, got {}", other.kind_tag()),
        }
        assert_eq!(serde_json::to_value(parsed).unwrap(), command);
    }
}

#[test]
fn set_track_state_rejects_missing_flags_null_unknown_and_non_boolean_values() {
    let base = serde_json::json!({
        "kind": "timeline.set-track-state", "commandId": "track-state",
        "expectedRevision": 0, "sceneId": "scene-main",
        "payload": {"payloadVersion": 1, "trackId": "track", "muted": true}
    });
    for payload in [
        serde_json::json!({"payloadVersion": 1, "trackId": "track"}),
        serde_json::json!({"payloadVersion": 1, "trackId": "", "muted": true}),
        serde_json::json!({"payloadVersion": 1, "muted": true}),
        serde_json::json!({"payloadVersion": 1, "trackId": null, "muted": true}),
        serde_json::json!({"payloadVersion": 1, "trackId": "track", "muted": true, "extra": false}),
    ] {
        let mut command = base.clone();
        command["payload"] = payload;
        assert!(parse_timeline_edit_command(&command).is_none());
        assert!(serde_json::from_value::<TimelineEditCommand>(command).is_err());
    }
    for field in ["muted", "hidden"] {
        for invalid in [
            Value::Null,
            serde_json::json!(0),
            serde_json::json!("false"),
        ] {
            let mut command = base.clone();
            command["payload"][field] = invalid;
            assert!(
                parse_timeline_edit_command(&command).is_none(),
                "invalid {field}"
            );
            assert!(serde_json::from_value::<TimelineEditCommand>(command).is_err());
        }
    }
}

#[test]
fn track_capabilities_remain_execution_rules_not_wire_rules() {
    // Track type is resolved from the scene by the executor, not supplied on the wire.
    let command = serde_json::json!({
        "kind": "timeline.set-track-state", "commandId": "capability",
        "expectedRevision": 0, "sceneId": "scene-main",
        "payload": {"payloadVersion": 1, "trackId": "audio-track", "hidden": true}
    });
    assert!(parse_timeline_edit_command(&command).is_some());
    let batch = serde_json::json!({
        "kind": "timeline.batch", "commandId": "batch-state",
        "expectedRevision": 0, "sceneId": "scene-main",
        "payload": {"payloadVersion": 1, "operations": [
            {"kind": "timeline.set-track-state", "payload": command["payload"]}
        ]}
    });
    let parsed = parse_timeline_edit_command(&batch).expect("state operation parses in batch");
    assert_eq!(serde_json::to_value(parsed).unwrap(), batch);
}

#[test]
fn add_track_default_placement_is_optional_strict_and_round_trips() {
    let base = serde_json::json!({
        "kind": "timeline.add-track", "commandId": "add-default",
        "expectedRevision": 0, "sceneId": "scene-main",
        "payload": {"payloadVersion": 1, "type": "video", "trackId": "overlay"}
    });
    let parsed = parse_timeline_edit_command(&base).expect("legacy add parses");
    match &parsed {
        TimelineEditCommand::AddTrack { payload, .. } => assert_eq!(payload.placement, None),
        other => panic!("expected add-track, got {}", other.kind_tag()),
    }
    assert_eq!(serde_json::to_value(parsed).unwrap(), base);
    let mut command = base.clone();
    command["payload"]["placement"] = serde_json::json!("default");
    command["payload"]["displayIndex"] = serde_json::json!(2);
    let parsed = parse_timeline_edit_command(&command).expect("default with explicit index parses");
    assert_eq!(serde_json::to_value(parsed).unwrap(), command);
    for invalid in [
        Value::Null,
        serde_json::json!("auto"),
        serde_json::json!({"mode": "default"}),
        serde_json::json!(true),
    ] {
        command["payload"]["placement"] = invalid;
        assert!(parse_timeline_edit_command(&command).is_none());
        assert!(serde_json::from_value::<TimelineEditCommand>(command.clone()).is_err());
    }
}

#[test]
fn set_element_state_round_trips_and_is_strict() {
    let command = serde_json::json!({
        "kind": "timeline.set-element-state", "commandId": "state", "expectedRevision": 0,
        "sceneId": "scene-main", "mergeKey": "state-gesture", "recordHistory": false,
        "payload": {"payloadVersion": 1, "elementId": "element", "sourceTrackId": "video", "hidden": true, "isSourceAudioEnabled": false}
    });
    let parsed = parse_timeline_edit_command(&command).expect("state payload parses");
    assert_eq!(parsed.kind_tag(), "timeline.set-element-state");
    assert_eq!(parsed.merge_key(), Some("state-gesture"));
    assert!(!parsed.records_history());
    assert_eq!(serde_json::to_value(parsed).unwrap(), command);
    for payload in [
        serde_json::json!({"payloadVersion": 1, "elementId": "element"}),
        serde_json::json!({"payloadVersion": 1, "elementId": "", "hidden": true}),
        serde_json::json!({"payloadVersion": 1, "elementId": "element", "hidden": null}),
        serde_json::json!({"payloadVersion": 1, "elementId": "element", "isSourceAudioEnabled": "false"}),
        serde_json::json!({"payloadVersion": 1, "elementId": "element", "sourceTrackId": null, "hidden": true}),
        serde_json::json!({"payloadVersion": 1, "elementId": "element", "hidden": true, "extra": false}),
    ] {
        let mut invalid = command.clone();
        invalid["payload"] = payload;
        assert!(parse_timeline_edit_command(&invalid).is_none());
    }
}

#[test]
fn toggle_source_audio_round_trips_and_is_strict() {
    let command = serde_json::json!({
        "kind": "timeline.toggle-source-audio", "commandId": "audio", "expectedRevision": 0,
        "sceneId": "scene-main", "payload": {"payloadVersion": 1, "elementId": "video", "sourceTrackId": "video-track", "audioElementId": "audio", "newTrackId": "audio-track", "mediaAvailable": true, "mediaHasAudio": false}
    });
    let parsed = parse_timeline_edit_command(&command).expect("audio payload parses");
    assert_eq!(parsed.kind_tag(), "timeline.toggle-source-audio");
    assert_eq!(serde_json::to_value(parsed).unwrap(), command);
    for (field, value) in [
        ("elementId", Value::Null),
        ("sourceTrackId", serde_json::json!("")),
        ("audioElementId", serde_json::json!("")),
        ("newTrackId", Value::Null),
        ("mediaAvailable", Value::Null),
        ("mediaAvailable", serde_json::json!(1)),
        ("mediaHasAudio", Value::Null),
        ("mediaHasAudio", serde_json::json!("true")),
    ] {
        let mut invalid = command.clone();
        invalid["payload"][field] = value;
        assert!(
            parse_timeline_edit_command(&invalid).is_none(),
            "invalid {field}"
        );
    }
    let mut unknown = command;
    unknown["payload"]["extra"] = serde_json::json!(true);
    assert!(parse_timeline_edit_command(&unknown).is_none());
}

#[test]
fn element_state_kinds_round_trip_individually_and_in_batch() {
    use rimecut_headless::TimelineCommandKind;
    for (kind, payload) in [
        (
            "timeline.set-element-state",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "hidden": false}),
        ),
        (
            "timeline.set-element-state",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "isSourceAudioEnabled": true}),
        ),
        (
            "timeline.toggle-source-audio",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "sourceTrackId": "track", "audioElementId": "audio", "newTrackId": "new-track", "mediaAvailable": false}),
        ),
        (
            "timeline.toggle-source-audio",
            serde_json::json!({"payloadVersion": 1, "elementId": "element", "sourceTrackId": "track", "audioElementId": "audio", "newTrackId": "new-track", "mediaAvailable": true, "mediaHasAudio": true}),
        ),
    ] {
        let parsed_kind: TimelineCommandKind =
            serde_json::from_value(serde_json::json!(kind)).unwrap();
        assert_eq!(
            serde_json::to_value(parsed_kind).unwrap(),
            serde_json::json!(kind)
        );
        let command = serde_json::json!({"kind": kind, "commandId": "state-command", "expectedRevision": 9, "sceneId": "scene-main", "mergeKey": "state-gesture", "recordHistory": false, "payload": payload});
        let parsed =
            parse_timeline_edit_command(&command).expect("structurally valid state command");
        assert_eq!(parsed.command_id(), "state-command");
        assert_eq!(parsed.expected_revision(), 9);
        assert_eq!(parsed.scene_id(), "scene-main");
        assert_eq!(parsed.merge_key(), Some("state-gesture"));
        assert!(!parsed.records_history());
        assert_eq!(serde_json::to_value(parsed).unwrap(), command);
        // Capability and media-availability checks belong to the executor, not the parser.
        let batch = serde_json::json!({"kind": "timeline.batch", "commandId": "state-batch", "expectedRevision": 9, "sceneId": "scene-main", "payload": {"payloadVersion": 1, "operations": [{"kind": kind, "payload": payload}]}});
        let parsed = parse_timeline_edit_command(&batch).expect("state operation parses in batch");
        assert_eq!(serde_json::to_value(parsed).unwrap(), batch);
        for field in payload.as_object().unwrap().keys() {
            let mut missing = command.clone();
            missing["payload"].as_object_mut().unwrap().remove(field);
            if field != "mediaHasAudio" {
                assert!(
                    parse_timeline_edit_command(&missing).is_none(),
                    "missing required {kind}/{field}"
                );
            }
        }
        for field in ["elementId", "sourceTrackId", "audioElementId", "newTrackId"] {
            if payload.get(field).is_none() {
                continue;
            }
            for invalid in [Value::Null, serde_json::json!(""), serde_json::json!(1)] {
                let mut bad = command.clone();
                bad["payload"][field] = invalid;
                assert!(
                    parse_timeline_edit_command(&bad).is_none(),
                    "invalid {kind}/{field}"
                );
            }
        }
        for field in [
            "hidden",
            "isSourceAudioEnabled",
            "mediaAvailable",
            "mediaHasAudio",
        ] {
            if payload.get(field).is_none() {
                continue;
            }
            for invalid in [
                Value::Null,
                serde_json::json!(0),
                serde_json::json!("false"),
            ] {
                let mut bad = command.clone();
                bad["payload"][field] = invalid;
                assert!(
                    parse_timeline_edit_command(&bad).is_none(),
                    "invalid {kind}/{field}"
                );
                let mut bad_batch = batch.clone();
                bad_batch["payload"]["operations"][0]["payload"] = bad["payload"].clone();
                assert!(parse_timeline_edit_command(&bad_batch).is_none());
            }
        }
    }
}

fn effect_command(payload: Value) -> Value {
    serde_json::json!({"kind":"timeline.edit-effect","commandId":"effects","expectedRevision":7,"sceneId":"scene-main","mergeKey":"effect-gesture","recordHistory":false,"payload":payload})
}

#[test]
fn effect_actions_round_trip_complete_opaque_bodies_and_all_envelope_accessors() {
    use rimecut_headless::{EffectAction, TimelineCommandKind, TimelineEditEffectPayload};
    let kind: TimelineCommandKind =
        serde_json::from_value(serde_json::json!("timeline.edit-effect")).unwrap();
    assert_eq!(kind, TimelineCommandKind::EditEffect);
    for extra in [
        serde_json::json!({"action":"add","effect":{"id":"fx","type":"plugin:opaque","params":{"amount":0.75,"label":"soft","use":true},"enabled":true,"vendor":{"id":"opaque","array":[null,1,false]}}}),
        serde_json::json!({"action":"remove","effectId":"fx"}),
        serde_json::json!({"action":"params","effectId":"fx","params":{"amount":2,"next":"x","flag":false}}),
        serde_json::json!({"action":"set-enabled","effectId":"fx","enabled":false}),
        serde_json::json!({"action":"reorder","fromIndex":0,"toIndex":9007199254740991u64}),
        serde_json::json!({"action":"replace-list","effects":[{"id":"fx","type":"blur","params":{},"enabled":false,"vendor":[null,{"deep":"retained"}]},{"id":"fx","type":"glow","params":{},"enabled":true}]}),
    ] {
        let mut payload =
            serde_json::json!({"payloadVersion":1,"elementId":"e","sourceTrackId":"main"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let command = effect_command(payload.clone());
        let parsed = parse_timeline_edit_command(&command).expect("valid effect intent");
        assert_eq!(parsed.kind_tag(), "timeline.edit-effect");
        assert_eq!(parsed.command_id(), "effects");
        assert_eq!(parsed.expected_revision(), 7);
        assert_eq!(parsed.scene_id(), "scene-main");
        assert_eq!(parsed.merge_key(), Some("effect-gesture"));
        assert!(!parsed.records_history());
        assert_eq!(serde_json::to_value(parsed).unwrap(), command);
        let typed: TimelineEditEffectPayload = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(serde_json::to_value(typed).unwrap(), payload);
        let batch = serde_json::json!({"kind":"timeline.batch","commandId":"effect-batch","expectedRevision":7,"sceneId":"scene-main","payload":{"payloadVersion":1,"operations":[{"kind":"timeline.edit-effect","payload":payload}]}});
        assert_eq!(
            serde_json::to_value(
                parse_timeline_edit_command(&batch).expect("effect leaf in batch")
            )
            .unwrap(),
            batch
        );
    }
    assert_eq!(
        serde_json::to_value(EffectAction::ReplaceList).unwrap(),
        "replace-list"
    );
}

#[test]
fn effect_actions_require_exact_conditional_fields_and_portable_effect_schema() {
    for extra in [
        serde_json::json!({"action":"add","effect":{"id":"fx","type":"blur","params":{},"enabled":true}}),
        serde_json::json!({"action":"remove","effectId":"fx"}),
        serde_json::json!({"action":"params","effectId":"fx","params":{}}),
        serde_json::json!({"action":"set-enabled","effectId":"fx","enabled":true}),
        serde_json::json!({"action":"reorder","fromIndex":0,"toIndex":1}),
        serde_json::json!({"action":"replace-list","effects":[]}),
    ] {
        let mut payload =
            serde_json::json!({"payloadVersion":1,"elementId":"e","sourceTrackId":"main"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        for field in payload.as_object().unwrap().keys() {
            let mut missing = payload.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(
                parse_timeline_edit_command(&effect_command(missing)).is_none(),
                "required field {field}"
            );
            let mut null = payload.clone();
            null[field] = Value::Null;
            assert!(
                parse_timeline_edit_command(&effect_command(null)).is_none(),
                "null field {field}"
            );
        }
        for field in [
            "effect",
            "effects",
            "effectId",
            "params",
            "enabled",
            "fromIndex",
            "toIndex",
            "unknown",
        ] {
            if payload.get(field).is_some() {
                continue;
            }
            let mut invalid = payload.clone();
            invalid[field] = Value::Null;
            assert!(
                parse_timeline_edit_command(&effect_command(invalid)).is_none(),
                "forbidden field {field} in {extra}"
            );
        }
    }
    for invalid in [
        serde_json::json!(-1),
        serde_json::json!(0.5),
        serde_json::json!(9007199254740992u64),
        Value::Null,
        serde_json::json!("1"),
    ] {
        for field in ["fromIndex", "toIndex"] {
            let mut payload = serde_json::json!({"payloadVersion":1,"elementId":"e","sourceTrackId":"main","action":"reorder","fromIndex":0,"toIndex":0});
            payload[field] = invalid.clone();
            assert!(parse_timeline_edit_command(&effect_command(payload)).is_none());
        }
    }
    for bad in [
        serde_json::json!({"id":"","type":"blur","params":{},"enabled":true}),
        serde_json::json!({"id":"fx","type":"","params":{},"enabled":true}),
        serde_json::json!({"id":"fx","type":"blur","params":{}}),
        serde_json::json!({"id":"fx","type":"blur","params":{"a":null},"enabled":true}),
        serde_json::json!({"id":"fx","type":"blur","params":{"a":[]},"enabled":true}),
        serde_json::json!({"id":"fx","type":"blur","params":{},"enabled":true,"vendor":{"bytes":[0]}}),
        serde_json::json!({"id":"fx","type":"blur","params":{},"enabled":true,"vendor":{"nativeHandle":1}}),
        serde_json::json!({"id":"fx","type":"blur","params":{},"enabled":true,"vendor":"DATA:image/png;base64,AAA"}),
    ] {
        for extra in [
            serde_json::json!({"action":"add","effect":bad}),
            serde_json::json!({"action":"replace-list","effects":[bad]}),
        ] {
            let mut payload =
                serde_json::json!({"payloadVersion":1,"elementId":"e","sourceTrackId":"main"});
            payload
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert!(parse_timeline_edit_command(&effect_command(payload)).is_none());
        }
    }
}

#[test]
fn semantic_animation_retime_actions_round_trip_public_typed_envelopes() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/timeline-animation-semantic-matrix.json"
    );
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("semantic fixture"))
            .expect("semantic fixture JSON");
    let cases = fixture["cases"].as_array().expect("semantic cases");
    assert!(
        cases.len() >= 14,
        "all seven actions per kind plus value-family cases"
    );
    let mut actions = std::collections::BTreeSet::new();
    for (index, case) in cases.iter().enumerate() {
        let kind = case["kind"].as_str().expect("kind");
        let action = case["payload"]["action"].as_str().expect("action");
        actions.insert(format!("{kind}:{action}"));
        let command = serde_json::json!({
            "kind":kind,"commandId":format!("serde-semantic-{index}"),
            "expectedRevision":index,"sceneId":"scene-main","payload":case["payload"]
        });
        let parsed: TimelineEditCommand = serde_json::from_value(command.clone())
            .unwrap_or_else(|error| panic!("{} typed deserialize: {error}", case["name"]));
        let round_trip = serde_json::to_value(parsed).expect("typed serialization");
        assert_eq!(
            canonical_json_string(&round_trip),
            canonical_json_string(&command),
            "typed envelope round-trip for {}",
            case["name"]
        );
        assert!(
            parse_timeline_edit_command(&command).is_some(),
            "public parser for {}",
            case["name"]
        );
    }
    assert_eq!(actions.len(), 14, "each action has a typed serde envelope");
}

#[test]
fn duplicate_payload_is_strict_and_round_trips() {
    let command = serde_json::json!({
        "kind":"timeline.duplicate", "commandId":"duplicate", "expectedRevision":7, "sceneId":"scene",
        "payload":{"payloadVersion":1,"tracks":[
            {"sourceTrackId":"source-a","newTrackId":"copy-a","elements":[{"elementId":"a","newElementId":"a-copy"}]},
            {"sourceTrackId":"source-b","newTrackId":"copy-b","elements":[{"elementId":"b","newElementId":"b-copy"}]}
        ]}
    });
    let parsed: TimelineEditCommand =
        serde_json::from_value(command.clone()).expect("duplicate parses");
    assert_eq!(
        canonical_json_string(&serde_json::to_value(parsed).unwrap()),
        canonical_json_string(&command)
    );
    for invalid in [
        serde_json::json!({"payloadVersion":1,"tracks":[]}),
        serde_json::json!({"payloadVersion":1,"tracks":[{"sourceTrackId":"source","newTrackId":"copy","elements":[{"elementId":"a","newElementId":"copy-a"},{"elementId":"a","newElementId":"copy-b"}]}]}),
        serde_json::json!({"payloadVersion":1,"tracks":[{"sourceTrackId":"source","newTrackId":"copy","elements":[{"elementId":"a","newElementId":"copy-a","extra":true}]}]}),
    ] {
        let mut bad = command.clone();
        bad["payload"] = invalid;
        assert!(
            parse_timeline_edit_command(&bad).is_none(),
            "invalid duplicate payload must reject"
        );
    }
}
