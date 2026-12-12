use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn element(id: &str, start: i64) -> Value {
    json!({"id":id,"type":"video","startTime":start,"duration":10,"vendor":{"keep":true}})
}
fn doc() -> Value {
    json!({"scenes":[{"sceneId":"s","payload":{"scenePayload":{"id":"s","tracks":{"main":{"id":"m","type":"video","elements":[element("a",20),element("b",40),element("c",60)]},"overlay":[{"id":"o","type":"video","elements":[]}],"audio":[]}}}}]})
}
fn batch(operations: Value, policy: Option<&str>) -> Value {
    let mut command = json!({"kind":"timeline.batch","commandId":"batch","sceneId":"s","expectedRevision":1,"payload":{"payloadVersion":1,"operations":operations}});
    if let Some(policy) = policy {
        command["payload"]["ripplePolicy"] = json!(policy);
    }
    command
}
fn movement(id: &str, source: &str, target: &str, start: i64) -> Value {
    json!({"kind":"timeline.move","payload":{"payloadVersion":1,"elementId":id,"sourceTrackId":source,"toTrackId":target,"startTime":start,"ripplePolicy":"close"}})
}
fn apply(document: &Value, command: &Value) -> Value {
    match execute_edit_on_document(document, command) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        other => panic!("expected apply: {other:?}"),
    }
}
#[test]
fn original_coordinate_moves_have_two_freed_intervals() {
    let scene = apply(
        &doc(),
        &batch(
            json!([movement("a", "m", "m", 0), movement("b", "m", "m", 30)]),
            None,
        ),
    );
    let entries = scene["tracks"]["main"]["elements"].as_array().unwrap();
    assert_eq!(
        entries
            .iter()
            .map(|e| (e["id"].as_str().unwrap(), e["startTime"].as_i64().unwrap()))
            .collect::<Vec<_>>(),
        vec![("c", 30), ("a", 0), ("b", 10)]
    );
    assert_eq!(entries[1]["vendor"], json!({"keep":true}));
}
#[test]
fn original_source_swaps_and_duplicate_rejection() {
    let mut document = doc();
    document["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["elements"] =
        json!([element("d", 0)]);
    let scene = apply(
        &document,
        &batch(
            json!([movement("a", "m", "o", 0), movement("d", "o", "m", 20)]),
            Some("close"),
        ),
    );
    assert_eq!(scene["tracks"]["overlay"][0]["elements"][0]["id"], "a");
    assert!(matches!(
        execute_edit_on_document(
            &document,
            &batch(
                json!([movement("a", "m", "o", 0), movement("a", "m", "m", 20)]),
                None
            )
        ),
        EditExecOutcome::Rejected(_)
    ));
}
#[test]
fn display_index_shapes_and_atomic_rollback() {
    let add = json!({"kind":"timeline.add-track","payload":{"payloadVersion":1,"type":"audio","trackId":"sound","displayIndex":0}});
    let scene = apply(&doc(), &batch(json!([add.clone()]), None));
    assert_eq!(scene["tracks"]["audio"][0]["muted"], false);
    assert!(scene["tracks"]["audio"][0].get("hidden").is_none());
    let original = doc();
    assert!(matches!(
        execute_edit_on_document(
            &original,
            &batch(json!([add, movement("absent", "m", "o", 0)]), None)
        ),
        EditExecOutcome::Rejected(_)
    ));
    assert_eq!(original, doc());
}

#[test]
fn joined_interval_protects_gap_and_prune_keeps_main() {
    let mut document = doc();
    document["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["elements"] =
        json!([element("d", 0)]);
    let mut command = batch(
        json!([movement("a", "m", "m", 0), movement("d", "o", "m", 20)]),
        Some("close"),
    );
    command["payload"]["pruneEmptyTracks"] = json!(true);
    let scene = apply(&document, &command);
    // a vacates [10,30); joining d protects [20,30), leaving only ten ticks.
    let entries = scene["tracks"]["main"]["elements"].as_array().unwrap();
    assert_eq!(entries[0]["startTime"], 30);
    assert_eq!(entries[1]["startTime"], 50);
    assert!(scene["tracks"]["overlay"].as_array().unwrap().is_empty());
    assert_eq!(scene["tracks"]["main"]["id"], "m");
}

#[test]
fn gauge_and_sticker_extensions_survive_group_move() {
    let mut document = doc();
    let scene = &mut document["scenes"][0]["payload"]["scenePayload"];
    scene["tracks"]["overlay"] = json!([
        {"id":"g1","type":"graphic","elements":[{"id":"g","type":"gauge","startTime":20,"duration":10,"customGauge":{"dial":[1,2]}}]},
        {"id":"g2","type":"graphic","elements":[{"id":"st","type":"sticker","startTime":40,"duration":10,"customSticker":{"url":"opaque"}}]}
    ]);
    let expected_g = scene["tracks"]["overlay"][0]["elements"][0].clone();
    let expected_st = scene["tracks"]["overlay"][1]["elements"][0].clone();
    let result = apply(
        &document,
        &batch(
            json!([
                movement("g", "g1", "g2", 20),
                movement("st", "g2", "g1", 40)
            ]),
            Some("close"),
        ),
    );
    assert_eq!(result["tracks"]["overlay"][0]["elements"][0], expected_st);
    assert_eq!(result["tracks"]["overlay"][1]["elements"][0], expected_g);
}

#[test]
fn display_indices_build_video_and_audio_order_and_reject_scene_duplicate() {
    let add = |kind: &str, id: &str, index: u64| json!({"kind":"timeline.add-track","payload":{"payloadVersion":1,"type":kind,"trackId":id,"displayIndex":index}});
    let scene = apply(
        &doc(),
        &batch(
            json!([
                add("video", "v1", 0),
                add("video", "v2", 1),
                add("audio", "a1", 99),
                add("audio", "a2", 4)
            ]),
            None,
        ),
    );
    assert_eq!(
        scene["tracks"]["overlay"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["v1", "v2", "o"]
    );
    assert_eq!(scene["tracks"]["audio"][0]["id"], "a2");
    assert_eq!(scene["tracks"]["audio"][1]["id"], "a1");
    assert_eq!(scene["tracks"]["overlay"][0]["muted"], false);
    assert_eq!(scene["tracks"]["overlay"][0]["hidden"], false);
    assert!(matches!(
        execute_edit_on_document(&doc(), &batch(json!([add("audio", "m", 0)]), None)),
        EditExecOutcome::Rejected(_)
    ));
}

#[test]
fn global_leave_suppresses_inner_close_and_source_mismatch_rejects() {
    let scene = apply(
        &doc(),
        &batch(json!([movement("a", "m", "m", 0)]), Some("leave")),
    );
    assert_eq!(scene["tracks"]["main"]["elements"][0]["startTime"], 40);
    assert!(matches!(
        execute_edit_on_document(&doc(), &batch(json!([movement("a", "o", "m", 0)]), None)),
        EditExecOutcome::Rejected(_)
    ));
}
