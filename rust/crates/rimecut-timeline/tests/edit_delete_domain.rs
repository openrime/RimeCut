use rimecut_timeline::execute_edit_pair;
use serde_json::{json, Value};

fn document() -> Value {
    let element = |id: &str| json!({"id": id, "type": "video", "startTime": 0, "duration": 10});
    json!({"scenes":[{"sceneId":"scene","payload":{"scenePayload":{"tracks":{
        "main":{"id":"main","type":"video","elements":[element("same")],"transitions":[{"elementAId":"same","elementBId":"other"}]},
        "overlay":[{"id":"overlay","type":"video","elements":[element("same")],"transitions":[{"elementAId":"same","elementBId":"other"}]}],
        "audio":[]
    }}}}]})
}

fn command(payload: Value) -> Value {
    json!({"kind":"timeline.delete","commandId":"delete","sceneId":"scene","payload":payload})
}

#[test]
fn delete_uses_source_track_for_duplicate_element_ids_and_connected_transitions() {
    let result = execute_edit_pair(
        &document(),
        &command(json!({"payloadVersion":1,"elementId":"same","sourceTrackId":"overlay","removeConnectedTransitions":true})),
    ).expect("delete should apply");
    assert_eq!(result.1["tracks"]["main"]["elements"][0]["id"], "same");
    assert!(
        result.1["tracks"]["main"]["transitions"]
            .as_array()
            .unwrap()
            .len()
            == 1
    );
    assert!(result.1["tracks"]["overlay"][0]["elements"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(result.1["tracks"]["overlay"][0]["transitions"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn delete_with_wrong_source_track_rejects_without_partial_mutation() {
    let original = document();
    let result = execute_edit_pair(
        &original,
        &command(
            json!({"payloadVersion":1,"elementId":"same","sourceTrackId":"missing","removeConnectedTransitions":true}),
        ),
    );
    assert!(result.is_err());
    assert_eq!(original, document());
}

#[test]
fn batch_move_duplicate_ids_are_qualified_by_source_track() {
    let original = document();
    let result = execute_edit_pair(
        &original,
        &json!({"kind":"timeline.batch","commandId":"batch","sceneId":"scene","payload":{"payloadVersion":1,"operations":[
            {"kind":"timeline.move","payload":{"payloadVersion":1,"elementId":"same","sourceTrackId":"main","toTrackId":"overlay","startTime":1}},
            {"kind":"timeline.move","payload":{"payloadVersion":1,"elementId":"same","sourceTrackId":"overlay","toTrackId":"main","startTime":2}}
        ]}}),
    );
    assert!(
        result.is_ok(),
        "cross-track duplicate IDs should be independent: {result:?}"
    );
}

#[test]
fn batch_move_uses_original_track_qualified_duplicate_instances() {
    let original = json!({"scenes":[{"sceneId":"scene","payload":{"scenePayload":{"tracks":{
        "main":{"id":"main","type":"video","elements":[{"id":"same","type":"video","marker":"main","startTime":0,"duration":10}]},
        "overlay":[{"id":"overlay","type":"video","elements":[{"id":"same","type":"video","marker":"overlay","startTime":20,"duration":10}]}],
        "audio":[]
    }}}}]});
    let result = execute_edit_pair(
        &original,
        &json!({"kind":"timeline.batch","commandId":"swap","sceneId":"scene","payload":{"payloadVersion":1,"operations":[
            {"kind":"timeline.move","payload":{"payloadVersion":1,"elementId":"same","sourceTrackId":"main","toTrackId":"overlay","startTime":20}},
            {"kind":"timeline.move","payload":{"payloadVersion":1,"elementId":"same","sourceTrackId":"overlay","toTrackId":"main","startTime":0}}
        ]}}),
    ).expect("qualified duplicate swap should apply");
    assert_eq!(
        result.1["tracks"]["main"]["elements"][0]["marker"],
        "overlay"
    );
    assert_eq!(
        result.1["tracks"]["overlay"][0]["elements"][0]["marker"],
        "main"
    );
}

#[test]
fn close_ripple_deletes_track_qualified_duplicate_and_shifts_following_clip() {
    let original = json!({"scenes":[{"sceneId":"scene","payload":{"scenePayload":{"tracks":{
        "main":{"id":"main","type":"video","elements":[{"id":"same","type":"video","startTime":0,"duration":10}]},
        "overlay":[{"id":"overlay","type":"video","elements":[
            {"id":"same","type":"video","startTime":0,"duration":10},
            {"id":"following","type":"video","startTime":20,"duration":10}
        ]}],
        "audio":[]
    }}}}]});
    let result = execute_edit_pair(
        &original,
        &json!({"kind":"timeline.batch","commandId":"delete-ripple","sceneId":"scene","payload":{"payloadVersion":1,"ripplePolicy":"close","operations":[
            {"kind":"timeline.delete","payload":{"payloadVersion":1,"elementId":"same","sourceTrackId":"overlay"}}
        ]}}),
    ).expect("track-qualified delete should apply");
    assert_eq!(result.1["tracks"]["main"]["elements"][0]["id"], "same");
    assert_eq!(
        result.1["tracks"]["overlay"][0]["elements"][0]["startTime"],
        10
    );
}
