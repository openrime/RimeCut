use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn effect(id: &str, kind: &str) -> Value {
    json!({"id":id,"type":kind,"params":{"amount":1,"label":"old","enabled":true},"enabled":true,"vendor":{"keep":[1,2]}})
}
fn video(id: &str, effects: Value) -> Value {
    json!({"id":id,"type":"video","effects":effects,"animations":{"opacity":{"keys":[{"time":0,"value":1}]}},"vendor":{"keep":true}})
}
fn document() -> Value {
    json!({"scenes":[{"sceneId":"s","payload":{"scenePayload":{"id":"s","tracks":{"main":{"id":"main","type":"video","elements":[video("v",json!([effect("a","blur"),effect("b","glow"),effect("b","glow")]))]},"overlay":[{"id":"gauge-track","type":"graphic","elements":[json!({"id":"g","type":"gauge","effects":[],"opaque":{"retain":true}})]}],"audio":[]}}}}]})
}
fn command(action: &str, more: Value) -> Value {
    let mut payload =
        json!({"payloadVersion":1,"elementId":"v","sourceTrackId":"main","action":action});
    payload
        .as_object_mut()
        .expect("payload object")
        .extend(more.as_object().expect("extra object").clone());
    json!({"kind":"timeline.edit-effect","commandId":"effect","expectedRevision":0,"sceneId":"s","payload":payload})
}
fn applied(doc: &Value, command: &Value) -> Value {
    let before = doc.clone();
    let result = match execute_edit_on_document(doc, command) {
        EditExecOutcome::Applied {
            scene_id,
            scene_payload,
        } => {
            assert_eq!(scene_id, "s");
            scene_payload
        }
        other => panic!("expected applied outcome, got {other:?}"),
    };
    assert_eq!(*doc, before);
    result
}
fn rejected(doc: &Value, command: &Value, reason: &str) {
    let before = doc.clone();
    match execute_edit_on_document(doc, command) {
        EditExecOutcome::Rejected(error) => assert_eq!(error.reason, reason, "{error:?}"),
        other => panic!("expected rejection, got {other:?}"),
    }
    assert_eq!(*doc, before);
}
fn effects(scene: &Value) -> &Vec<Value> {
    scene["tracks"]["main"]["elements"][0]["effects"]
        .as_array()
        .expect("effect list")
}

#[test]
fn add_preserves_opaque_fields_and_rejects_duplicate_before_publish() {
    let doc = document();
    let incoming = json!({"id":"c","type":"vignette","params":{"amount":0.5,"name":"soft","on":true},"enabled":false,"unknown":{"deep":[null,{"ok":true}]}});
    let actual = applied(&doc, &command("add", json!({"effect":incoming})));
    assert_eq!(effects(&actual)[3], incoming);
    assert_eq!(
        actual["tracks"]["main"]["elements"][0]["animations"],
        document()["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]
            ["animations"]
    );
    rejected(
        &doc,
        &command("add", json!({"effect":effect("a","blur")})),
        "payload-invalid",
    );
}

#[test]
fn remove_deletes_every_duplicate_and_keeps_explicit_empty_list() {
    let actual = applied(&document(), &command("remove", json!({"effectId":"b"})));
    assert_eq!(effects(&actual), &vec![effect("a", "blur")]);
    let mut doc = document();
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["effects"] =
        json!([effect("a", "blur")]);
    let actual = applied(&doc, &command("remove", json!({"effectId":"a"})));
    assert_eq!(
        actual["tracks"]["main"]["elements"][0]["effects"],
        json!([])
    );
}

#[test]
fn params_merge_and_enabled_update_all_duplicate_ids_without_replacing_metadata() {
    let doc = document();
    let actual = applied(
        &doc,
        &command(
            "params",
            json!({"effectId":"b","params":{"amount":2,"next":"x"}}),
        ),
    );
    for item in effects(&actual).iter().filter(|item| item["id"] == "b") {
        assert_eq!(
            item["params"],
            json!({"amount":2,"label":"old","enabled":true,"next":"x"})
        );
        assert_eq!(item["vendor"], json!({"keep":[1,2]}));
    }
    let actual = applied(
        &doc,
        &command("set-enabled", json!({"effectId":"b","enabled":false})),
    );
    assert!(effects(&actual)
        .iter()
        .filter(|item| item["id"] == "b")
        .all(|item| item["enabled"] == false));
}

#[test]
fn reorder_clamps_destination_and_rejects_bad_source_index() {
    let doc = document();
    let actual = applied(
        &doc,
        &command("reorder", json!({"fromIndex":0,"toIndex":999})),
    );
    assert_eq!(
        effects(&actual)
            .iter()
            .map(|item| item["id"].as_str().expect("id"))
            .collect::<Vec<_>>(),
        vec!["b", "b", "a"]
    );
    rejected(
        &doc,
        &command("reorder", json!({"fromIndex":3,"toIndex":0})),
        "payload-invalid",
    );
}

#[test]
fn replace_list_is_pure_and_accepts_duplicate_ids() {
    let doc = document();
    let replacement = json!([effect("x", "blur"), effect("x", "glow")]);
    let actual = applied(
        &doc,
        &command("replace-list", json!({"effects":replacement})),
    );
    assert_eq!(effects(&actual), replacement.as_array().expect("array"));
    assert_eq!(
        actual["tracks"]["main"]["elements"][0]["animations"],
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["animations"]
    );
}

#[test]
fn guard_and_capability_validation_cover_gauge_opaque_and_nonvisual_elements() {
    let doc = document();
    let mut gauge = command(
        "replace-list",
        json!({"effects":[effect("g","gauge-effect")]}),
    );
    gauge["payload"]["elementId"] = json!("g");
    gauge["payload"]["sourceTrackId"] = json!("gauge-track");
    let actual = applied(&doc, &gauge);
    assert_eq!(
        actual["tracks"]["overlay"][0]["elements"][0]["effects"][0]["id"],
        "g"
    );
    let mut nonvisual = doc.clone();
    nonvisual["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["type"] =
        json!("audio");
    rejected(
        &nonvisual,
        &command("replace-list", json!({"effects":[]})),
        "payload-invalid",
    );
    let mut wrong = command("replace-list", json!({"effects":[]}));
    wrong["payload"]["sourceTrackId"] = json!("missing");
    rejected(&doc, &wrong, "element-not-found");
}

#[test]
fn strict_portable_payload_and_late_batch_failure_never_publish() {
    let doc = document();
    for effect in [
        json!({"id":"x","type":"blur","params":{"x":null},"enabled":true}),
        json!({"id":"x","type":"blur","params":{"x":{}},"enabled":true}),
        json!({"id":"x","type":"blur","params":{},"enabled":true,"bitmap":"opaque"}),
        json!({"id":"x","type":"blur","params":{},"enabled":true,"nativeHandle":"opaque"}),
    ] {
        rejected(
            &doc,
            &command("add", json!({"effect":effect})),
            "payload-invalid",
        );
    }
    let batch = json!({"kind":"timeline.batch","commandId":"batch","expectedRevision":0,"sceneId":"s","payload":{"payloadVersion":1,"operations":[
        {"kind":"timeline.edit-effect","payload":command("params", json!({"effectId":"a","params":{"amount":9}}))["payload"].clone()},
        {"kind":"timeline.edit-effect","payload":command("remove", json!({"effectId":"missing"}))["payload"].clone()}
    ]}});
    rejected(&doc, &batch, "element-not-found");
}

#[test]
fn all_six_actions_reject_foreign_conditionals_and_allow_missing_effect_arrays() {
    let doc = document();
    for (action, fields) in [
        ("add", json!({"effect":effect("fresh", "blur")})),
        ("remove", json!({"effectId":"a"})),
        ("params", json!({"effectId":"a","params":{"amount":3}})),
        ("set-enabled", json!({"effectId":"a","enabled":false})),
        ("reorder", json!({"fromIndex":0,"toIndex":0})),
        ("replace-list", json!({"effects":[]})),
    ] {
        let parsed =
            rimecut_headless::parse_timeline_edit_command(&command(action, fields.clone()));
        assert!(parsed.is_some(), "valid action {action}");
        let mut foreign = command(action, fields);
        foreign["payload"]["effectId"] = json!("a");
        if action != "remove" && action != "params" && action != "set-enabled" {
            assert!(
                rimecut_headless::parse_timeline_edit_command(&foreign).is_none(),
                "foreign field accepted for {action}"
            );
        }
    }
    let mut absent = document();
    absent["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]
        .as_object_mut()
        .expect("element")
        .remove("effects");
    let actual = applied(
        &absent,
        &command("add", json!({"effect":effect("fresh", "blur")})),
    );
    assert_eq!(
        actual["tracks"]["main"]["elements"][0]["effects"],
        json!([effect("fresh", "blur")])
    );
}
