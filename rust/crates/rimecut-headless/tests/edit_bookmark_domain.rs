use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn scene(bookmarks: Value) -> Value {
    json!({"id":"s","vendor":{"keep":[1,2]},"tracks":{"main":{"id":"main","elements":[]},"overlay":[{"type":"graphic","elements":[{"type":"gauge","opaque":{"keep":true}}]}],"audio":[],"opaque":42},"bookmarks":bookmarks})
}
fn document(bookmarks: Value) -> Value {
    json!({"timeline":{"frameRateNumerator":30000,"frameRateDenominator":1001},"scenes":[{"sceneId":"s","payload":{"scenePayload":scene(bookmarks),"opaque":"wrapper"}}]})
}
fn command(payload: Value) -> Value {
    json!({"kind":"timeline.edit-bookmark","sceneId":"s","commandId":"bookmark","expectedRevision":0,"payload":payload})
}
fn applied(doc: &Value, payload: Value) -> Value {
    match execute_edit_on_document(doc, &command(payload)) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        other => panic!("expected applied: {other:?}"),
    }
}
fn rejected(doc: &Value, cmd: Value, reason: &str) {
    let before = doc.clone();
    match execute_edit_on_document(doc, &cmd) {
        EditExecOutcome::Rejected(error) => assert_eq!(error.reason, reason, "{error:?}"),
        other => panic!("expected rejection: {other:?}"),
    }
    assert_eq!(*doc, before);
}
#[test]
fn fractional_fps_and_half_frame_have_fixed_tick_oracles() {
    let doc = document(json!([]));
    for (input, expected) in [(2002, 4004), (2001, 0), (6006, 8008), (6005, 4004)] {
        assert_eq!(
            applied(
                &doc,
                json!({"payloadVersion":1,"action":"toggle","time":input,"snapToFrame":true})
            ),
            scene(json!([{"time":expected}]))
        );
    }
    let doc =
        document(json!([{"time":4004,"opaque":"source"},{"time":8008,"opaque":"destination"}]));
    assert_eq!(
        applied(
            &doc,
            json!({"payloadVersion":1,"action":"move","time":2002,"toTime":6006,"snapToFrame":true})
        ),
        scene(json!([{"time":8008,"opaque":"source"},{"time":8008,"opaque":"destination"}]))
    );
}
#[test]
fn duplicate_operations_and_stable_sort_preserve_entire_scene() {
    let bookmarks = json!([{"time":30,"id":"a"},{"time":10,"id":"first"},{"time":10,"id":"second"},{"time":20,"id":"b"}]);
    let doc = document(bookmarks);
    for (payload, expected) in [
        (
            json!({"payloadVersion":1,"action":"toggle","time":10}),
            json!([{"time":30,"id":"a"},{"time":10,"id":"second"},{"time":20,"id":"b"}]),
        ),
        (
            json!({"payloadVersion":1,"action":"remove","time":10}),
            json!([{"time":30,"id":"a"},{"time":20,"id":"b"}]),
        ),
        (
            json!({"payloadVersion":1,"action":"toggle","time":15}),
            json!([{"time":10,"id":"first"},{"time":10,"id":"second"},{"time":15},{"time":20,"id":"b"},{"time":30,"id":"a"}]),
        ),
        (
            json!({"payloadVersion":1,"action":"move","time":30,"toTime":10}),
            json!([{"time":10,"id":"a"},{"time":10,"id":"first"},{"time":10,"id":"second"},{"time":20,"id":"b"}]),
        ),
        (
            json!({"payloadVersion":1,"action":"move","time":10,"toTime":10}),
            json!([{"time":10,"id":"first"},{"time":10,"id":"second"},{"time":20,"id":"b"},{"time":30,"id":"a"}]),
        ),
    ] {
        assert_eq!(applied(&doc, payload), scene(expected));
    }
}
#[test]
fn updates_clear_only_explicit_fields_and_preserve_order_unknowns_and_gauges() {
    let doc = document(
        json!([{"time":20,"note":"old","color":"red","duration":12,"opaque":{"keep":true}},{"time":20,"note":null},{"time":1}]),
    );
    assert_eq!(
        applied(
            &doc,
            json!({"payloadVersion":1,"action":"update","time":20,"updates":{"note":null,"color":null,"duration":null}})
        ),
        scene(json!([{"time":20,"opaque":{"keep":true}},{"time":20,"note":null},{"time":1}]))
    );
    assert_eq!(
        applied(
            &doc,
            json!({"payloadVersion":1,"action":"update","time":20,"updates":{}})
        ),
        doc["scenes"][0]["payload"]["scenePayload"]
    );
    assert_eq!(
        applied(
            &doc,
            json!({"payloadVersion":1,"action":"update","time":20,"updates":{"note":"new","duration":0}})
        ),
        scene(
            json!([{"time":20,"note":"new","color":"red","duration":0,"opaque":{"keep":true}},{"time":20,"note":null},{"time":1}])
        )
    );
}
#[test]
fn malformed_payloads_and_missing_targets_are_structured_rejections() {
    let doc = document(json!([]));
    for payload in [
        json!(null),
        json!({}),
        json!({"payloadVersion":1,"action":"toggle","time":0,"unknown":1}),
        json!({"payloadVersion":1,"action":"toggle","time":0,"snapToFrame":null}),
        json!({"payloadVersion":1,"action":"toggle","time":0,"updates":null}),
        json!({"payloadVersion":1,"action":"remove","time":0,"toTime":1}),
        json!({"payloadVersion":1,"action":"move","time":0}),
        json!({"payloadVersion":1,"action":"move","time":0,"toTime":1,"updates":{}}),
        json!({"payloadVersion":1,"action":"update","time":0}),
        json!({"payloadVersion":1,"action":"update","time":0,"updates":null}),
        json!({"payloadVersion":1,"action":"update","time":0,"updates":{"unknown":1}}),
        json!({"payloadVersion":1,"action":"update","time":0,"updates":{"note":1}}),
        json!({"payloadVersion":1,"action":"toggle","time":-1}),
        json!({"payloadVersion":1,"action":"toggle","time":1.5}),
        json!({"payloadVersion":1,"action":"toggle","time":9007199254740992u64}),
        json!({"payloadVersion":1,"action":"move","time":0,"toTime":9007199254740992u64}),
        json!({"payloadVersion":1,"action":"update","time":0,"updates":{"duration":-1}}),
    ] {
        rejected(&doc, command(payload), "payload-invalid");
    }
    for payload in [
        json!({"payloadVersion":1,"action":"remove","time":1}),
        json!({"payloadVersion":1,"action":"update","time":1,"updates":{}}),
        json!({"payloadVersion":1,"action":"move","time":1,"toTime":2}),
    ] {
        rejected(&doc, command(payload), "element-not-found");
    }
}
#[test]
fn invalid_fps_unsafe_snaps_and_invalid_bookmark_arrays_are_atomic() {
    let snap = json!({"payloadVersion":1,"action":"toggle","time":0,"snapToFrame":true});
    for (n, d) in [
        (0, 1),
        (30, 0),
        (7, 3),
        (4294967296u64, 1),
        (1, 4294967296u64),
    ] {
        let mut doc = document(json!([]));
        doc["timeline"]["frameRateNumerator"] = json!(n);
        doc["timeline"]["frameRateDenominator"] = json!(d);
        rejected(&doc, command(snap.clone()), "payload-invalid");
    }
    let mut doc = document(json!([]));
    doc["timeline"] = json!({"frameRateNumerator":1,"frameRateDenominator":4000000000u64});
    rejected(
        &doc,
        command(
            json!({"payloadVersion":1,"action":"toggle","time":9007199254740991u64,"snapToFrame":true}),
        ),
        "payload-invalid",
    );
    for bookmarks in [
        json!(null),
        json!({}),
        json!([null]),
        json!([{"time":-1}]),
        json!([{"time":9007199254740992u64}]),
        json!([{"time":1,"note":4}]),
    ] {
        rejected(
            &document(bookmarks),
            command(json!({"payloadVersion":1,"action":"toggle","time":0})),
            "payload-invalid",
        );
    }
}
#[test]
fn late_batch_rejection_cannot_publish_earlier_bookmark_edits() {
    let doc = document(json!([{"time":10,"opaque":true}]));
    let batch = json!({"kind":"timeline.batch","sceneId":"s","commandId":"batch","payload":{"payloadVersion":1,"operations":[{"kind":"timeline.edit-bookmark","payload":{"payloadVersion":1,"action":"toggle","time":20}},{"kind":"timeline.edit-bookmark","payload":{"payloadVersion":1,"action":"remove","time":999}}]}});
    rejected(&doc, batch, "element-not-found");
}
