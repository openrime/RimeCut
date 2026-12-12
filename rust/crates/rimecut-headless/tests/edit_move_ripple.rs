use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn clip(id: &str, start_time: i64) -> Value {
    json!({
        "type": "video",
        "id": id,
        "name": id,
        "startTime": start_time,
        "duration": 100,
        "trimStart": 0,
        "trimEnd": 0,
        "params": {},
        "mediaId": format!("media-{id}"),
        "sourceDuration": 1_000,
    })
}

fn document_with_tracks() -> Value {
    json!({
        "scenes": [{
            "sceneId": "scene-main",
            "payload": { "scenePayload": {
                "id": "scene-main",
                "name": "main",
                "isMain": true,
                "order": 0,
                "tracks": {
                    "overlay": [{
                        "type": "video",
                        "id": "track-video-2",
                        "name": "Overlay",
                        "hidden": false,
                        "elements": [],
                    }],
                    "main": {
                        "type": "video",
                        "id": "track-video-1",
                        "name": "Main",
                        "hidden": false,
                        "elements": [clip("target", 100), clip("later", 200)],
                    },
                    "audio": [],
                },
                "bookmarks": [],
                "createdAt": "2026-10-13T00:00:00Z",
                "updatedAt": "2026-10-13T00:00:00Z",
            }},
        }],
    })
}

fn move_command(to_track_id: &str, start_time: i64, ripple_policy: Option<&str>) -> Value {
    let mut command = json!({
        "kind": "timeline.move",
        "commandId": "move-ripple",
        "expectedRevision": 1,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "elementId": "target",
            "toTrackId": to_track_id,
            "startTime": start_time,
        },
    });
    if let Some(ripple_policy) = ripple_policy {
        command["payload"]["ripplePolicy"] = json!(ripple_policy);
    }
    command
}

fn applied_scene(command: &Value) -> Value {
    match execute_edit_on_document(&document_with_tracks(), command) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        EditExecOutcome::Rejected(rejection) => panic!("expected move to apply: {rejection:?}"),
        EditExecOutcome::AppliedWithSettings { .. } => panic!("unexpected settings outcome"),
    }
}

fn element_start(scene: &Value, track_id: &str, element_id: &str) -> i64 {
    let tracks = &scene["tracks"];
    let track = if tracks["main"]["id"].as_str() == Some(track_id) {
        &tracks["main"]
    } else {
        tracks["overlay"]
            .as_array()
            .and_then(|overlay| {
                overlay
                    .iter()
                    .find(|track| track["id"].as_str() == Some(track_id))
            })
            .unwrap_or_else(|| panic!("track {track_id} missing"))
    };
    track["elements"]
        .as_array()
        .and_then(|elements| {
            elements
                .iter()
                .find(|element| element["id"].as_str() == Some(element_id))
        })
        .and_then(|element| element["startTime"].as_i64())
        .unwrap_or_else(|| panic!("element {element_id} missing"))
}

#[test]
fn same_track_earlier_move_closes_the_freed_gap() {
    let scene = applied_scene(&move_command("track-video-1", 0, Some("close")));
    assert_eq!(element_start(&scene, "track-video-1", "target"), 0);
    assert_eq!(element_start(&scene, "track-video-1", "later"), 100);
}

#[test]
fn same_track_later_move_does_not_shift_entries() {
    let scene = applied_scene(&move_command("track-video-1", 300, Some("close")));
    assert_eq!(element_start(&scene, "track-video-1", "later"), 200);
}

#[test]
fn cross_track_close_move_does_not_ripple_the_original_track() {
    let scene = applied_scene(&move_command("track-video-2", 0, Some("close")));
    assert_eq!(element_start(&scene, "track-video-1", "later"), 200);
    assert_eq!(element_start(&scene, "track-video-2", "target"), 0);
}

#[test]
fn leave_and_omitted_move_policies_keep_the_freed_gap() {
    for ripple_policy in [None, Some("leave")] {
        let scene = applied_scene(&move_command("track-video-1", 0, ripple_policy));
        assert_eq!(element_start(&scene, "track-video-1", "later"), 200);
    }
}

#[test]
fn graphic_sticker_and_gauge_moves_preserve_every_field() {
    for element_type in ["graphic", "sticker", "gauge"] {
        let mut document = document_with_tracks();
        let scene = &mut document["scenes"][0]["payload"]["scenePayload"];
        scene["customSceneData"] = json!({ "keep": [1, 2, 3] });
        let mut element = clip("target", 100);
        element["type"] = json!(element_type);
        element["customElementData"] = json!({ "nested": [true, "keep", null] });
        element["effects"] = json!([{ "id": "effect", "future": { "keep": true } }]);
        scene["tracks"]["main"]["elements"] = json!([]);
        scene["tracks"]["overlay"] = json!([
            { "id": "source", "type": "graphic", "elements": [element] },
            { "id": "destination", "type": "graphic", "customTrackData": 42, "elements": [] }
        ]);
        let mut expected = scene.clone();
        let mut moved = expected["tracks"]["overlay"][0]["elements"]
            .as_array_mut()
            .unwrap()
            .remove(0);
        moved["startTime"] = json!(0);
        expected["tracks"]["overlay"][1]["elements"]
            .as_array_mut()
            .unwrap()
            .push(moved);
        match execute_edit_on_document(&document, &move_command("destination", 0, Some("close"))) {
            EditExecOutcome::Applied { scene_payload, .. } => assert_eq!(scene_payload, expected),
            EditExecOutcome::Rejected(rejection) => {
                panic!("{element_type} move rejected: {rejection:?}")
            }
            EditExecOutcome::AppliedWithSettings { .. } => panic!("unexpected settings outcome"),
        }
    }
}

#[test]
fn invalid_move_policy_rejects_without_mutating_document() {
    for policy in [Value::Null, json!("compress"), json!(true)] {
        let document = document_with_tracks();
        let before = document.clone();
        let mut command = move_command("track-video-1", 0, None);
        command["payload"]["ripplePolicy"] = policy;
        match execute_edit_on_document(&document, &command) {
            EditExecOutcome::Rejected(rejection) => assert_eq!(rejection.reason, "payload-invalid"),
            EditExecOutcome::Applied { .. } => panic!("invalid move policy applied"),
            EditExecOutcome::AppliedWithSettings { .. } => panic!("unexpected settings outcome"),
        }
        assert_eq!(document, before);
    }
}

#[test]
fn gauge_move_and_remove_source_batch_preserves_scene_fields() {
    let mut document = document_with_tracks();
    let scene = &mut document["scenes"][0]["payload"]["scenePayload"];
    let mut gauge = clip("target", 100);
    gauge["type"] = json!("gauge");
    gauge["customGaugeData"] = json!({ "ticks": [1, 5, 10] });
    scene["customSceneData"] = json!({ "preserved": true });
    scene["tracks"]["main"]["elements"] = json!([]);
    scene["tracks"]["overlay"] = json!([
        { "id": "source", "type": "graphic", "elements": [gauge] },
        { "id": "destination", "type": "graphic", "elements": [], "customTrackData": [1, 2] }
    ]);
    let mut expected = scene.clone();
    let source = expected["tracks"]["overlay"]
        .as_array_mut()
        .unwrap()
        .remove(0);
    let mut moved = source["elements"][0].clone();
    moved["startTime"] = json!(0);
    expected["tracks"]["overlay"][0]["elements"] = json!([moved]);
    let command = json!({
        "kind": "timeline.batch", "commandId": "gauge-move-cleanup",
        "expectedRevision": 1, "sceneId": "scene-main",
        "payload": { "payloadVersion": 1, "operations": [
            { "kind": "timeline.move", "payload": {
                "payloadVersion": 1, "elementId": "target", "toTrackId": "destination", "startTime": 0
            } },
            { "kind": "timeline.remove-track", "payload": { "payloadVersion": 1, "trackId": "source" } }
        ] }
    });
    match execute_edit_on_document(&document, &command) {
        EditExecOutcome::Applied { scene_payload, .. } => assert_eq!(scene_payload, expected),
        EditExecOutcome::Rejected(rejection) => {
            panic!("gauge cleanup batch rejected: {rejection:?}")
        }
        EditExecOutcome::AppliedWithSettings { .. } => panic!("unexpected settings outcome"),
    }
}

#[test]
fn head_trim_with_unchanged_end_never_ripples_following_element() {
    let document = document_with_tracks();
    let trim = json!({"kind":"timeline.trim","payload":{"payloadVersion":1,"elementId":"target","startTime":150,"duration":50,"trimStart":50,"ripplePolicy":"close"}});
    let command = json!({"kind":"timeline.trim","commandId":"head-trim","expectedRevision":1,"sceneId":"scene-main","payload":trim["payload"]});
    let scene = match execute_edit_on_document(&document, &command) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        other => panic!("head trim rejected: {other:?}"),
    };
    assert_eq!(element_start(&scene, "track-video-1", "later"), 200);
    let batch = json!({"kind":"timeline.batch","commandId":"head-trim-batch","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"ripplePolicy":"close","operations":[trim]}});
    let scene = match execute_edit_on_document(&document, &batch) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        other => panic!("batch head trim rejected: {other:?}"),
    };
    assert_eq!(element_start(&scene, "track-video-1", "later"), 200);
}

#[test]
fn batch_policy_controls_ripple_delete_once() {
    let document = document_with_tracks();
    for (policy, expected_start) in [("close", 100), ("leave", 200)] {
        let command = json!({"kind":"timeline.batch","commandId":"ripple-delete-batch","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"ripplePolicy":policy,"operations":[{"kind":"timeline.ripple-delete","payload":{"payloadVersion":1,"elementId":"target","gapPolicy":"close"}}]}});
        match execute_edit_on_document(&document, &command) {
            EditExecOutcome::Applied { scene_payload, .. } => {
                assert_eq!(
                    element_start(&scene_payload, "track-video-1", "later"),
                    expected_start
                );
                assert_eq!(
                    scene_payload["tracks"]["main"]["elements"]
                        .as_array()
                        .unwrap()
                        .len(),
                    1
                );
            }
            other => panic!("batch ripple delete rejected: {other:?}"),
        }
    }
    let legacy = json!({"kind":"timeline.batch","commandId":"legacy-delete-batch","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"operations":[{"kind":"timeline.ripple-delete","payload":{"payloadVersion":1,"elementId":"target","gapPolicy":"close"}}]}});
    match execute_edit_on_document(&document, &legacy) {
        EditExecOutcome::Applied { scene_payload, .. } => {
            assert_eq!(element_start(&scene_payload, "track-video-1", "later"), 100)
        }
        other => panic!("legacy ripple delete rejected: {other:?}"),
    }
    for invalid in [json!(null), json!("invalid")] {
        let command = json!({"kind":"timeline.batch","commandId":"bad-delete-policy","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"ripplePolicy":"leave","operations":[{"kind":"timeline.ripple-delete","payload":{"payloadVersion":1,"elementId":"target","gapPolicy":invalid}}]}});
        assert!(matches!(
            execute_edit_on_document(&document, &command),
            EditExecOutcome::Rejected(_)
        ));
    }
}

#[test]
fn add_track_rejects_unsafe_display_index_before_insertion() {
    let document = document_with_tracks();
    let command = json!({"kind":"timeline.add-track","commandId":"unsafe-index","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"type":"video","trackId":"new-track","displayIndex":9_007_199_254_740_992_u64}});
    assert!(matches!(
        execute_edit_on_document(&document, &command),
        EditExecOutcome::Rejected(_)
    ));
    let mut safe = command;
    safe["payload"]["displayIndex"] = json!(9_007_199_254_740_991_u64);
    match execute_edit_on_document(&document, &safe) {
        EditExecOutcome::Applied { scene_payload, .. } => {
            assert_eq!(scene_payload["tracks"]["overlay"][1]["id"], "new-track")
        }
        other => panic!("safe display index rejected: {other:?}"),
    }
}

#[test]
fn trim_preserves_complete_raw_scene_and_unknown_elements() {
    let mut document = document_with_tracks();
    let scene = &mut document["scenes"][0]["payload"]["scenePayload"];
    scene["vendor"] = json!({"keep":[null,true,3]});
    scene["tracks"]["main"]["transitions"] = json!([{"id":"future-transition","vendor":true}]);
    scene["tracks"]["main"]["elements"][0]["effects"] =
        json!([{"id":"effect","type":"vendor-effect","enabled":true,"params":{},"vendor":null}]);
    scene["tracks"]["main"]["elements"][0]["masks"] =
        json!([{"type":"future-mask","opaque":[1,2]}]);
    scene["tracks"]["overlay"][0]["elements"] =
        json!([{"id":"future","type":"vendor-element","payload":{"keep":true}}]);
    let mut expected = scene.clone();
    expected["tracks"]["main"]["elements"][0]["duration"] = json!(60);
    expected["tracks"]["main"]["elements"][1]["startTime"] = json!(160);
    let command = json!({"kind":"timeline.trim","commandId":"lossless-trim","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"elementId":"target","duration":60,"ripplePolicy":"close"}});
    let before = document.clone();
    match execute_edit_on_document(&document, &command) {
        EditExecOutcome::Applied { scene_payload, .. } => assert_eq!(scene_payload, expected),
        other => panic!("raw trim rejected: {other:?}"),
    }
    assert_eq!(document, before);
}

#[test]
fn trim_changes_only_requested_fields_without_materializing_defaults() {
    let mut document = document_with_tracks();
    let scene = &mut document["scenes"][0]["payload"]["scenePayload"];
    scene["tracks"]["main"]["elements"][0]["effects"] =
        json!([{"id":"e","type":"fx","enabled":true,"params":{},"opaque":{"keep":null}}]);
    let mut expected = scene.clone();
    expected["tracks"]["main"]["elements"][0]["trimEnd"] = json!(40);
    let command = json!({"kind":"timeline.trim","commandId":"exact-trim","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"elementId":"target","trimEnd":40}});
    match execute_edit_on_document(&document, &command) {
        EditExecOutcome::Applied { scene_payload, .. } => assert_eq!(scene_payload, expected),
        other => panic!("trim rejected: {other:?}"),
    }
}

#[test]
fn raw_trim_rejects_invalid_ticks_without_mutating_input() {
    let document = document_with_tracks();
    let before = document.clone();
    for invalid in [
        json!(null),
        json!("60"),
        json!(1.5),
        json!(-1),
        json!(9_007_199_254_740_992_u64),
    ] {
        let command = json!({"kind":"timeline.trim","commandId":"invalid-trim","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"elementId":"target","duration":invalid}});
        assert!(
            matches!(
                execute_edit_on_document(&document, &command),
                EditExecOutcome::Rejected(_)
            ),
            "accepted invalid duration: {invalid}"
        );
        assert_eq!(document, before);
    }
}

#[test]
fn trim_preserves_overlay_first_duplicate_id_lookup_and_ripple_scope() {
    let mut document = document_with_tracks();
    document["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["elements"] = json!([
        {"id":"target","type":"video","name":"overlay-target","startTime":0,"duration":100,"trimStart":0,"trimEnd":0,"params":{},"mediaId":"overlay-media"},
        {"id":"overlay-later","type":"video","name":"overlay-later","startTime":150,"duration":20,"trimStart":0,"trimEnd":0,"params":{},"mediaId":"overlay-media-2"}
    ]);
    let command = json!({"kind":"timeline.trim","commandId":"duplicate-order-trim","expectedRevision":1,"sceneId":"scene-main","payload":{"payloadVersion":1,"elementId":"target","duration":50,"ripplePolicy":"close"}});
    let scene = match execute_edit_on_document(&document, &command) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        other => panic!("duplicate trim rejected: {other:?}"),
    };
    expect_element_field(
        &scene["tracks"]["overlay"][0]["elements"],
        "target",
        "duration",
        50,
    );
    expect_element_field(
        &scene["tracks"]["overlay"][0]["elements"],
        "overlay-later",
        "startTime",
        100,
    );
    expect_element_field(
        &scene["tracks"]["main"]["elements"],
        "target",
        "duration",
        100,
    );
    expect_element_field(
        &scene["tracks"]["main"]["elements"],
        "later",
        "startTime",
        200,
    );
}

fn clip_with_media(id: &str, start_time: i64, media_id: &str) -> Value {
    let mut element = clip(id, start_time);
    element["mediaId"] = json!(media_id);
    element["name"] = json!(media_id);
    element["customElementData"] = json!({ "media": media_id });
    element
}

fn video_track(id: &str, elements: Value) -> Value {
    json!({
        "type": "video",
        "id": id,
        "name": id,
        "hidden": false,
        "elements": elements,
    })
}

fn scene_document(tracks: Value) -> Value {
    json!({
        "scenes": [{
            "sceneId": "scene-main",
            "payload": { "scenePayload": {
                "id": "scene-main",
                "name": "main",
                "isMain": true,
                "order": 0,
                "tracks": tracks,
                "bookmarks": [],
                "createdAt": "2026-10-13T00:00:00Z",
                "updatedAt": "2026-10-13T00:00:00Z",
            }},
        }],
    })
}

fn duplicate_track_document() -> Value {
    scene_document(json!({
        "main": video_track(
            "track-video-1",
            json!([clip_with_media("dup", 100, "main-media"), clip("main-later", 200)]),
        ),
        "overlay": [video_track(
            "track-video-2",
            json!([clip_with_media("dup", 300, "overlay-media"), clip("overlay-later", 400)]),
        )],
        "audio": [],
    }))
}

fn mixed_source_document() -> Value {
    scene_document(json!({
        "main": video_track(
            "track-video-1",
            json!([clip_with_media("alpha", 100, "alpha-media"), clip("main-later", 200)]),
        ),
        "overlay": [
            video_track(
                "track-video-2",
                json!([clip_with_media("beta", 100, "beta-media"), clip("track2-later", 200)]),
            ),
            video_track("track-video-3", json!([])),
        ],
        "audio": [],
    }))
}

fn batch_move_command(operations: Value) -> Value {
    json!({
        "kind": "timeline.batch",
        "commandId": "ripple-batch",
        "expectedRevision": 1,
        "sceneId": "scene-main",
        "payload": {
            "payloadVersion": 1,
            "ripplePolicy": "close",
            "operations": operations,
        },
    })
}

fn move_operation(
    element_id: &str,
    source_track_id: Option<&str>,
    to_track_id: &str,
    start_time: i64,
) -> Value {
    let mut payload = json!({
        "payloadVersion": 1,
        "elementId": element_id,
        "toTrackId": to_track_id,
        "startTime": start_time,
    });
    if let Some(source_track_id) = source_track_id {
        payload["sourceTrackId"] = json!(source_track_id);
    }
    json!({ "kind": "timeline.move", "payload": payload })
}

fn applied_from(document: &Value, command: &Value) -> Value {
    match execute_edit_on_document(document, command) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        other => panic!("expected batch to apply: {other:?}"),
    }
}

fn element<'a>(scene: &'a Value, track_id: &str, element_id: &str) -> &'a Value {
    let track = if scene["tracks"]["main"]["id"].as_str() == Some(track_id) {
        &scene["tracks"]["main"]
    } else {
        scene["tracks"]["overlay"]
            .as_array()
            .and_then(|overlay| {
                overlay
                    .iter()
                    .find(|track| track["id"].as_str() == Some(track_id))
            })
            .unwrap_or_else(|| panic!("track {track_id} missing"))
    };
    track["elements"]
        .as_array()
        .and_then(|elements| {
            elements
                .iter()
                .find(|element| element["id"].as_str() == Some(element_id))
        })
        .unwrap_or_else(|| panic!("element {element_id} missing on {track_id}"))
}

fn assert_no_private_tokens(scene: &Value) {
    assert!(
        !serde_json::to_string(scene)
            .unwrap()
            .contains("__rimecut_batch_element_token"),
        "private batch identity tokens leaked into the applied scene"
    );
}

#[test]
fn qualified_duplicate_id_cross_track_swaps_keep_both_source_gaps_open() {
    let document = duplicate_track_document();
    let command = batch_move_command(json!([
        move_operation("dup", Some("track-video-1"), "track-video-2", 0),
        move_operation("dup", Some("track-video-2"), "track-video-1", 0),
    ]));
    let scene = applied_from(&document, &command);
    assert_eq!(element_start(&scene, "track-video-1", "main-later"), 200);
    assert_eq!(element_start(&scene, "track-video-2", "overlay-later"), 400);
    assert_eq!(element_start(&scene, "track-video-1", "dup"), 0);
    assert_eq!(element_start(&scene, "track-video-2", "dup"), 0);
    // Each duplicate keeps the media and opaque fields it was moved with.
    assert_eq!(
        element(&scene, "track-video-1", "dup")["mediaId"],
        "overlay-media"
    );
    assert_eq!(
        element(&scene, "track-video-1", "dup")["customElementData"],
        json!({ "media": "overlay-media" })
    );
    assert_eq!(
        element(&scene, "track-video-2", "dup")["mediaId"],
        "main-media"
    );
    assert_eq!(
        element(&scene, "track-video-2", "dup")["customElementData"],
        json!({ "media": "main-media" })
    );
    assert_no_private_tokens(&scene);
}

#[test]
fn unqualified_cross_track_move_in_close_batch_keeps_the_source_gap() {
    let document = document_with_tracks();
    let command = batch_move_command(json!([move_operation("target", None, "track-video-2", 0)]));
    let scene = applied_from(&document, &command);
    assert_eq!(element_start(&scene, "track-video-1", "later"), 200);
    assert_eq!(element_start(&scene, "track-video-2", "target"), 0);
    assert_no_private_tokens(&scene);
}

#[test]
fn mixed_qualified_and_unqualified_cross_track_moves_keep_both_source_gaps() {
    let document = mixed_source_document();
    let command = batch_move_command(json!([
        move_operation("alpha", Some("track-video-1"), "track-video-2", 0),
        move_operation("beta", None, "track-video-3", 0),
    ]));
    let scene = applied_from(&document, &command);
    assert_eq!(element_start(&scene, "track-video-1", "main-later"), 200);
    assert_eq!(element_start(&scene, "track-video-2", "track2-later"), 200);
    assert_eq!(element_start(&scene, "track-video-2", "alpha"), 0);
    assert_eq!(element_start(&scene, "track-video-3", "beta"), 0);
    assert_eq!(
        element(&scene, "track-video-2", "alpha")["mediaId"],
        "alpha-media"
    );
    assert_eq!(
        element(&scene, "track-video-3", "beta")["mediaId"],
        "beta-media"
    );
    assert_no_private_tokens(&scene);
}

fn expect_element_field(elements: &serde_json::Value, id: &str, field: &str, expected: i64) {
    let value = elements
        .as_array()
        .unwrap()
        .iter()
        .find(|element| element["id"] == id)
        .unwrap();
    assert_eq!(value[field], expected);
}
