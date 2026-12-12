use rimecut_timeline::{
    execute_edit_on_document, synchronize_template_scene_snapshots, EditExecOutcome,
};
use serde_json::{json, Value};
fn source() -> Value {
    json!({"id":"source","isMain":false,"vendor":{"scene":true},"tracks":{"main":{"id":"main-source","type":"video","elements":[]},"overlay":[{"id":"graphic","type":"graphic","opaque":[1,2],"elements":[{"id":"gauge","type":"gauge","gaugeId":"speed","params":{"keep":1,"remove":2},"vendor":{"preserve":true},"effects":[{"id":"fx","opaque":true}]}]}],"audio":[]}})
}
fn document() -> Value {
    json!({"scenes":[{"sceneId":"source","payload":{"payloadHash":"old","scenePayload":source()}},{"sceneId":"main","payload":{"id":"main","isMain":true,"opaque":"retained","tracks":{"main":{"id":"main-track","type":"video","elements":[{"id":"linked","type":"template-clip","templateId":"source","templateScene":{"old":true},"params":{"opacity":0.8},"vendor":true},{"id":"unrelated","type":"template-clip","templateId":"other","templateScene":{"keep":true}}]},"overlay":[],"audio":[]}}}]})
}
fn command(params: Value, mode: &str) -> Value {
    json!({"kind":"timeline.set-params","commandId":"params","sceneId":"source","expectedRevision":0,"payload":{"payloadVersion":1,"elementId":"gauge","sourceTrackId":"graphic","mode":mode,"params":params}})
}
fn applied(doc: &Value, cmd: &Value) -> Value {
    match execute_edit_on_document(doc, cmd) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        other => panic!("expected applied: {other:?}"),
    }
}
#[test]
fn scalar_replace_and_merge_preserve_complete_nonstandard_element_and_scene_fields() {
    let doc = document();
    let original = source();
    let mut expected = original.clone();
    expected["tracks"]["overlay"][0]["elements"][0]["params"] =
        json!({"content":"中文文字","enabled":true,"opacity":0.8});
    let replaced = applied(
        &doc,
        &command(
            json!({"content":"中文文字","enabled":true,"opacity":0.8,"remove":null}),
            "replace",
        ),
    );
    assert_eq!(replaced, expected);
    let mut merged = original;
    merged["tracks"]["overlay"][0]["elements"][0]["params"] = json!({"keep":1,"new":3});
    assert_eq!(
        applied(&doc, &command(json!({"remove":null,"new":3}), "merge")),
        merged
    );
    assert_eq!(doc, document());
}
#[test]
fn rich_params_reject_bad_source_mode_and_nested_values_without_publishing_a_draft() {
    let doc = document();
    for field in [
        json!({"sourceTrackId":"wrong"}),
        json!({"sourceTrackId":null}),
        json!({"mode":"append"}),
        json!({"mode":null}),
        json!({"params":{"nested":{}}}),
        json!({"elementId":"missing"}),
    ] {
        let mut cmd = command(json!({"keep":3}), "replace");
        for (key, value) in field.as_object().unwrap() {
            cmd["payload"][key] = value.clone();
        }
        assert!(matches!(
            execute_edit_on_document(&doc, &cmd),
            EditExecOutcome::Rejected(_)
        ));
        assert_eq!(doc, document());
    }
    let cmd = command(json!({"keep":3}), "replace");
    let mut later = cmd["payload"].clone();
    later["elementId"] = json!("missing");
    let batch = json!({"kind":"timeline.batch","commandId":"batch","sceneId":"source","payload":{"payloadVersion":1,"operations":[{"kind":"timeline.set-params","payload":cmd["payload"]},{"kind":"timeline.set-params","payload":later}]}});
    assert!(matches!(
        execute_edit_on_document(&doc, &batch),
        EditExecOutcome::Rejected(_)
    ));
    assert_eq!(doc, document());
}
#[test]
fn template_snapshot_sync_updates_only_matching_main_track_and_never_changes_unrelated_data() {
    let doc = document();
    let edited = applied(&doc, &command(json!({"keep":4}), "replace"));
    let changes = synchronize_template_scene_snapshots(&doc, "source", &edited).unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].scene_id, "main");
    let mut expected = doc["scenes"][1]["payload"].clone();
    expected["tracks"]["main"]["elements"][0]["templateScene"] = edited.clone();
    assert_eq!(changes[0].scene_payload, expected);
    assert_eq!(doc, document());
    let mut already = doc.clone();
    already["scenes"][1]["payload"] = expected;
    assert!(
        synchronize_template_scene_snapshots(&already, "source", &edited)
            .unwrap()
            .is_empty()
    );
    assert!(
        synchronize_template_scene_snapshots(&doc, "main", &doc["scenes"][1]["payload"])
            .unwrap()
            .is_empty()
    );
    let mut wrong = edited;
    wrong["id"] = json!("other");
    assert!(synchronize_template_scene_snapshots(&doc, "source", &wrong).is_err());
}

#[test]
fn source_track_guard_resolves_duplicate_element_ids_in_the_requested_track() {
    let mut doc = document();
    let duplicate =
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["elements"][0].clone();
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["audio"] =
        json!([{"id":"earlier","type":"graphic","elements":[duplicate.clone()]}]);
    let result = applied(&doc, &command(json!({"keep":7}), "replace"));
    assert_eq!(result["tracks"]["audio"][0]["elements"][0], duplicate);
    assert_eq!(
        result["tracks"]["overlay"][0]["elements"][0]["params"],
        json!({"keep":7})
    );
}

#[test]
fn same_track_duplicate_ids_keep_legacy_all_match_parameter_replacement() {
    let mut doc = document();
    let mut duplicate =
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["elements"][0].clone();
    duplicate["vendor"] = json!({"second":true});
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["elements"]
        .as_array_mut()
        .unwrap()
        .push(duplicate.clone());
    let result = applied(&doc, &command(json!({"keep":8}), "replace"));
    let elements = result["tracks"]["overlay"][0]["elements"]
        .as_array()
        .unwrap();
    assert_eq!(elements.len(), 2);
    assert!(elements
        .iter()
        .all(|element| element["params"] == json!({"keep":8})));
    assert_eq!(elements[1]["vendor"], duplicate["vendor"]);
}
