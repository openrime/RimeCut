use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn video() -> Value {
    json!({"id":"v","type":"video","name":"Trimmed","mediaId":"media","startTime":240000,"duration":120000,"trimStart":60000,"trimEnd":30000,"sourceDuration":390000,"params":{"volume":-7.5,"muted":true,"opacity":0.4},"retime":{"speed":2,"preservePitch":true,"vendor":[1,2]},"hidden":true,"effects":[{"id":"fx","opaque":true}],"masks":[{"id":"mask"}],"vendor":{"keep":[1,2]},"animations":{"volume":{"keys":[{"id":"old-a","time":0,"value":-9,"segmentToNext":"bezier","leftHandle":{"dt":-1,"dv":2},"vendor":{"keep":true}},{"id":"old-b","time":120000,"value":-3}],"extrapolation":{"before":"hold","after":"linear"},"vendor":{"id":"not-a-key"}},"opacity":{"keys":[{"id":"opacity","time":0,"value":1}]},"vendor":{"keep":true}}})
}
fn document() -> Value {
    json!({"timeline":{"frameRateNumerator":60,"frameRateDenominator":1},"renderSettings":{"width":1234,"height":567,"vendor":true},"scenes":[{"sceneId":"s","payload":{"scenePayload":{"id":"s","opaque":{"keep":[1,2]},"tracks":{"main":{"id":"main","type":"video","elements":[video()],"vendor":true},"overlay":[{"id":"graphic","type":"graphic","elements":[{"id":"g","type":"gauge","gaugeId":"gauge","startTime":0,"duration":120000,"params":{"arbitrary":true},"unknown":{"keep":42}}]}],"audio":[],"opaque":true}},"wrapper":"keep"}}]})
}
fn scene(doc: &Value) -> &Value {
    &doc["scenes"][0]["payload"]["scenePayload"]
}
fn with_scene(mut doc: Value, value: Value) -> Value {
    doc["scenes"][0]["payload"]["scenePayload"] = value;
    doc
}
fn command(kind: &str, payload: Value) -> Value {
    json!({"kind":kind,"sceneId":"s","commandId":"state","expectedRevision":0,"payload":payload})
}
fn toggle() -> Value {
    command(
        "timeline.toggle-source-audio",
        json!({"payloadVersion":1,"elementId":"v","sourceTrackId":"main","audioElementId":"detached","newTrackId":"audio-new","mediaAvailable":true}),
    )
}
fn applied(doc: &Value, cmd: &Value) -> Value {
    let before = doc.clone();
    let result = match execute_edit_on_document(doc, cmd) {
        EditExecOutcome::Applied {
            scene_id,
            scene_payload,
        } => {
            assert_eq!(scene_id, "s");
            scene_payload
        }
        other => panic!("expected one scene outcome, got {other:?}"),
    };
    assert_eq!(*doc, before);
    result
}
fn rejected(doc: &Value, cmd: &Value, reason: &str) {
    let before = doc.clone();
    match execute_edit_on_document(doc, cmd) {
        EditExecOutcome::Rejected(error) => assert_eq!(error.reason, reason, "{error:?}"),
        other => panic!("expected rejection, got {other:?}"),
    }
    assert_eq!(*doc, before);
}
fn expected_audio() -> Value {
    json!({"id":"detached","type":"audio","sourceType":"upload","mediaId":"media","name":"Trimmed","startTime":240000,"duration":120000,"trimStart":60000,"trimEnd":30000,"sourceDuration":390000,"params":{"volume":-7.5,"muted":true},"retime":{"speed":2,"preservePitch":true,"vendor":[1,2]},"animations":{"volume":{"keys":[{"id":"detached:volume:0","time":0,"value":-9,"segmentToNext":"bezier","leftHandle":{"dt":-1,"dv":2},"vendor":{"keep":true}},{"id":"detached:volume:1","time":120000,"value":-3}],"extrapolation":{"before":"hold","after":"linear"},"vendor":{"id":"not-a-key"}}}})
}
#[test]
fn extraction_has_fixed_complete_audio_oracle_and_preserves_all_video_fields() {
    let doc = document();
    let actual = applied(&doc, &toggle());
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["elements"][0]["isSourceAudioEnabled"] = json!(false);
    expected["tracks"]["audio"] = json!([{"id":"audio-new","name":"Audio track","type":"audio","muted":false,"elements":[expected_audio()]}]);
    assert_eq!(actual, expected);
    assert_eq!(applied(&doc, &toggle()), actual, "IDs are deterministic");
}
#[test]
fn scalar_defaults_are_zero_db_and_false_and_only_old_optional_fields_copy() {
    let mut doc = document();
    let source = &mut doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0];
    source["params"] = json!({"volume":null,"muted":null,"other":7});
    for key in ["sourceDuration", "retime", "animations"] {
        source.as_object_mut().unwrap().remove(key);
    }
    let actual = applied(&doc, &toggle());
    assert_eq!(
        actual["tracks"]["audio"][0]["elements"][0],
        json!({"id":"detached","type":"audio","sourceType":"upload","mediaId":"media","name":"Trimmed","startTime":240000,"duration":120000,"trimStart":60000,"trimEnd":30000,"params":{"volume":0,"muted":false}})
    );
}
#[test]
fn composite_volume_preserves_metadata_and_maps_shared_ids_consistently() {
    let mut doc = document();
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["animations"]
        ["volume"] = json!({"a":{"keys":[{"id":"same","time":0,"value":-4}],"vendor":true},"b":{"keys":[{"id":"same","time":0,"value":-2},{"id":"other","time":10,"value":-1}],"extrapolation":{"after":"hold"}},"metadata":{"id":"leave-alone","opaque":[1,2]}});
    let actual = applied(&doc, &toggle());
    assert_eq!(
        actual["tracks"]["audio"][0]["elements"][0]["animations"],
        json!({"volume":{"a":{"keys":[{"id":"detached:volume:0","time":0,"value":-4}],"vendor":true},"b":{"keys":[{"id":"detached:volume:0","time":0,"value":-2},{"id":"detached:volume:1","time":10,"value":-1}],"extrapolation":{"after":"hold"}},"metadata":{"id":"leave-alone","opaque":[1,2]}}})
    );
}
fn audio_track(id: &str, element_id: &str, start: u64, duration: u64) -> Value {
    json!({"id":id,"type":"audio","vendor":{"keep":true},"elements":[{"id":element_id,"type":"audio","startTime":start,"duration":duration,"opaque":true}]})
}
#[test]
fn first_free_audio_is_reused_and_all_overlapping_tracks_create_below_main() {
    let mut doc = document();
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["audio"] = json!([
        audio_track("busy", "a", 240000, 1),
        audio_track("first-free", "b", 0, 240000),
        audio_track("later-free", "c", 360000, 1)
    ]);
    let actual = applied(&doc, &toggle());
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["elements"][0]["isSourceAudioEnabled"] = json!(false);
    expected["tracks"]["audio"][1]["elements"]
        .as_array_mut()
        .unwrap()
        .push(expected_audio());
    assert_eq!(actual, expected);
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["audio"] = json!([
        audio_track("busy", "a", 240000, 1),
        audio_track("also-busy", "b", 239999, 2)
    ]);
    let actual = applied(&doc, &toggle());
    assert_eq!(
        actual["tracks"]["audio"][0],
        json!({"id":"audio-new","name":"Audio track","type":"audio","muted":false,"elements":[expected_audio()]})
    );
    assert_eq!(
        actual["tracks"]["audio"][1],
        scene(&doc)["tracks"]["audio"][0]
    );
    assert_eq!(
        actual["tracks"]["audio"][2],
        scene(&doc)["tracks"]["audio"][1]
    );
}
#[test]
fn recovery_does_not_need_asset_or_unused_unique_ids_and_reextract_keeps_old_audio() {
    let doc = document();
    let extracted = applied(&doc, &toggle());
    let extracted_doc = with_scene(doc.clone(), extracted.clone());
    let mut recover = toggle();
    recover["payload"]["mediaAvailable"] = json!(false);
    recover["payload"]["mediaHasAudio"] = json!(false);
    recover["payload"]["audioElementId"] = json!("v");
    recover["payload"]["newTrackId"] = json!("main");
    let recovered = applied(&extracted_doc, &recover);
    let mut expected = extracted.clone();
    expected["tracks"]["main"]["elements"][0]["isSourceAudioEnabled"] = json!(true);
    assert_eq!(recovered, expected);
    let mut extract_again = toggle();
    extract_again["payload"]["audioElementId"] = json!("detached-again");
    extract_again["payload"]["newTrackId"] = json!("audio-again");
    let again = applied(&with_scene(doc, recovered), &extract_again);
    assert_eq!(again["tracks"]["audio"][1], extracted["tracks"]["audio"][0]);
    assert_eq!(again["tracks"]["audio"][0]["id"], "audio-again");
    assert_eq!(
        again["tracks"]["audio"][0]["elements"][0]["id"],
        "detached-again"
    );
    assert_eq!(
        again["tracks"]["main"]["elements"][0]["isSourceAudioEnabled"],
        false
    );
}
#[test]
fn raw_state_updates_all_matches_only_on_guarded_or_first_track() {
    let mut doc = document();
    let duplicate = json!({"id":"v","type":"image","opaque":{"keep":true}});
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"]
        .as_array_mut()
        .unwrap()
        .push(duplicate.clone());
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"][0]["elements"]
        .as_array_mut()
        .unwrap()
        .push(duplicate);
    let mut expected = scene(&doc).clone();
    for element in expected["tracks"]["main"]["elements"]
        .as_array_mut()
        .unwrap()
    {
        element["hidden"] = json!(false);
    }
    assert_eq!(
        applied(
            &doc,
            &command(
                "timeline.set-element-state",
                json!({"payloadVersion":1,"elementId":"v","hidden":false})
            )
        ),
        expected
    );
    let actual = applied(
        &doc,
        &command(
            "timeline.set-element-state",
            json!({"payloadVersion":1,"elementId":"v","sourceTrackId":"graphic","hidden":true}),
        ),
    );
    assert_eq!(actual["tracks"]["main"], scene(&doc)["tracks"]["main"]);
    assert_eq!(
        actual["tracks"]["overlay"][0]["elements"][1]["hidden"],
        true
    );
    rejected(
        &doc,
        &command(
            "timeline.set-element-state",
            json!({"payloadVersion":1,"elementId":"v","sourceTrackId":"audio-new","hidden":true}),
        ),
        "element-not-found",
    );
    rejected(
        &doc,
        &command(
            "timeline.set-element-state",
            json!({"payloadVersion":1,"elementId":"v","isSourceAudioEnabled":false}),
        ),
        "payload-invalid",
    );
}
#[test]
fn state_visual_capabilities_are_actual_types_and_flags_are_strict() {
    for kind in [
        "video",
        "image",
        "text",
        "sticker",
        "gauge",
        "graphic",
        "template-clip",
        "effect",
        "audio",
        "unknown",
    ] {
        let mut doc = document();
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["type"] =
            json!(kind);
        let cmd = command(
            "timeline.set-element-state",
            json!({"payloadVersion":1,"elementId":"v","hidden":false}),
        );
        if matches!(
            kind,
            "video" | "image" | "text" | "sticker" | "gauge" | "graphic"
        ) {
            let mut expected = scene(&doc).clone();
            expected["tracks"]["main"]["elements"][0]["hidden"] = json!(false);
            assert_eq!(applied(&doc, &cmd), expected);
        } else {
            rejected(&doc, &cmd, "payload-invalid");
        }
        let cmd = command(
            "timeline.set-element-state",
            json!({"payloadVersion":1,"elementId":"v","isSourceAudioEnabled":false}),
        );
        if kind == "video" {
            assert_eq!(
                applied(&doc, &cmd)["tracks"]["main"]["elements"][0]["isSourceAudioEnabled"],
                false
            );
        } else {
            rejected(&doc, &cmd, "payload-invalid");
        }
    }
    for payload in [
        json!(null),
        json!({}),
        json!({"payloadVersion":2,"elementId":"v","hidden":true}),
        json!({"payloadVersion":1,"elementId":"v"}),
        json!({"payloadVersion":1,"elementId":"v","hidden":null}),
        json!({"payloadVersion":1,"elementId":"v","hidden":1}),
        json!({"payloadVersion":1,"elementId":"v","hidden":true,"isSourceAudioEnabled":null}),
        json!({"payloadVersion":1,"elementId":"v","sourceTrackId":null,"hidden":true}),
        json!({"payloadVersion":1,"elementId":"v","sourceTrackId":"","hidden":true}),
        json!({"payloadVersion":1,"elementId":"v","hidden":true,"unknown":1}),
    ] {
        rejected(
            &document(),
            &command("timeline.set-element-state", payload),
            "payload-invalid",
        );
    }
}
#[test]
fn extraction_rejects_missing_capabilities_bad_guards_ids_and_times_atomically() {
    for (key, value, reason) in [
        ("mediaAvailable", json!(false), "payload-invalid"),
        ("mediaHasAudio", json!(false), "payload-invalid"),
        ("sourceTrackId", json!("graphic"), "element-not-found"),
        ("elementId", json!("absent"), "element-not-found"),
        ("audioElementId", json!("g"), "payload-invalid"),
        ("newTrackId", json!("graphic"), "payload-invalid"),
    ] {
        let mut cmd = toggle();
        cmd["payload"][key] = value;
        rejected(&document(), &cmd, reason);
    }
    for (key, value) in [
        ("duration", json!(0)),
        ("duration", json!(9007199254740992u64)),
        ("startTime", json!(-1)),
        ("startTime", json!(9007199254740991u64)),
        ("trimStart", json!(0.5)),
        ("trimEnd", json!(-1)),
        ("sourceDuration", json!(null)),
        ("mediaId", json!("")),
        ("type", json!("audio")),
        ("type", json!("image")),
    ] {
        let mut doc = document();
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0][key] = value;
        rejected(&doc, &toggle(), "payload-invalid");
    }
    for (key, value) in [("volume", json!("bad")), ("muted", json!(3))] {
        let mut doc = document();
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["params"]
            [key] = value;
        rejected(&doc, &toggle(), "payload-invalid");
    }
    for key in [
        "elementId",
        "sourceTrackId",
        "audioElementId",
        "newTrackId",
        "mediaAvailable",
    ] {
        let mut cmd = toggle();
        cmd["payload"].as_object_mut().unwrap().remove(key);
        rejected(&document(), &cmd, "payload-invalid");
        let mut cmd = toggle();
        cmd["payload"][key] = json!(null);
        rejected(&document(), &cmd, "payload-invalid");
    }
    let mut cmd = toggle();
    cmd["payload"]["mediaHasAudio"] = json!(null);
    rejected(&document(), &cmd, "payload-invalid");
    let mut cmd = toggle();
    cmd["payload"]["unknown"] = json!(true);
    rejected(&document(), &cmd, "payload-invalid");
    let mut doc = document();
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"]
        .as_array_mut()
        .unwrap()
        .push(video());
    rejected(&doc, &toggle(), "payload-invalid");
}
#[test]
fn batch_composes_both_new_kinds_and_late_failure_never_publishes_audio_or_flags() {
    let doc = document();
    let operations = json!([{"kind":"timeline.set-element-state","payload":{"payloadVersion":1,"elementId":"g","sourceTrackId":"graphic","hidden":true}},{"kind":"timeline.toggle-source-audio","payload":toggle()["payload"].clone()}]);
    let cmd = command(
        "timeline.batch",
        json!({"payloadVersion":1,"operations":operations}),
    );
    let actual = applied(&doc, &cmd);
    assert_eq!(
        actual["tracks"]["overlay"][0]["elements"][0]["hidden"],
        true
    );
    assert_eq!(
        actual["tracks"]["audio"][0]["elements"][0],
        expected_audio()
    );
    let mut late = cmd.clone();
    late["payload"]["operations"].as_array_mut().unwrap().push(json!({"kind":"timeline.set-element-state","payload":{"payloadVersion":1,"elementId":"absent","hidden":true}}));
    rejected(&doc, &late, "element-not-found");
    let mut late = cmd;
    late["payload"]["operations"].as_array_mut().unwrap().push(json!({"kind":"timeline.toggle-source-audio","payload":{"payloadVersion":1,"elementId":"v","sourceTrackId":"wrong","audioElementId":"later","newTrackId":"later-track","mediaAvailable":true}}));
    rejected(&doc, &late, "element-not-found");
}

#[test]
fn guard_resolves_first_track_identity_before_searching_matching_element() {
    let mut doc = document();
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"main","elements":[{"id":"only-later","type":"video"}]}));
    rejected(
        &doc,
        &command(
            "timeline.set-element-state",
            json!({"payloadVersion":1,"elementId":"only-later","sourceTrackId":"main","hidden":true}),
        ),
        "element-not-found",
    );
    let mut cmd = toggle();
    cmd["payload"]["elementId"] = json!("only-later");
    rejected(&doc, &cmd, "element-not-found");
}
#[test]
fn recovery_updates_all_video_matches_but_rejects_any_unsupported_duplicate() {
    let mut doc = document();
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]
        ["isSourceAudioEnabled"] = json!(false);
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"v","type":"video","opaque":true}));
    let mut cmd = toggle();
    cmd["payload"]["mediaAvailable"] = json!(false);
    let mut expected = scene(&doc).clone();
    for element in expected["tracks"]["main"]["elements"]
        .as_array_mut()
        .unwrap()
    {
        element["isSourceAudioEnabled"] = json!(true);
    }
    assert_eq!(applied(&doc, &cmd), expected);
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][1]["type"] =
        json!("audio");
    rejected(&doc, &cmd, "payload-invalid");
    rejected(
        &doc,
        &command(
            "timeline.set-element-state",
            json!({"payloadVersion":1,"elementId":"v","hidden":false}),
        ),
        "payload-invalid",
    );
}
#[test]
fn missing_scalar_params_default_and_existing_flag_values_do_not_imply_recovery() {
    for flag in [json!(null), json!(true), json!(0), json!("false")] {
        let mut doc = document();
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["params"] =
            json!({});
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]
            ["isSourceAudioEnabled"] = flag;
        let actual = applied(&doc, &toggle());
        assert_eq!(
            actual["tracks"]["audio"][0]["elements"][0]["params"],
            json!({"volume":0,"muted":false})
        );
        assert_eq!(
            actual["tracks"]["main"]["elements"][0]["isSourceAudioEnabled"],
            false
        );
    }
}
#[test]
fn regenerated_key_ids_never_reuse_source_ids_even_in_the_generated_namespace() {
    let mut doc = document();
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["animations"]
        ["volume"] = json!({"keys":[{"id":"detached:volume:0","time":0,"value":-1},{"id":"detached:volume:0:","time":1,"value":-2}]});
    let actual = applied(&doc, &toggle());
    assert_eq!(
        actual["tracks"]["audio"][0]["elements"][0]["animations"]["volume"],
        json!({"keys":[{"id":"detached:volume:0::","time":0,"value":-1},{"id":"detached:volume:1","time":1,"value":-2}]})
    );
}
