use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};
fn base() -> Value {
    json!({"timeline":{"frameRateNumerator":60,"frameRateDenominator":1},"renderSettings":{"width":1920,"height":1080,"background":{"type":"color","color":"#123456"}},"scenes":[{"sceneId":"s","payload":{"scenePayload":{"id":"s","tracks":{"main":{"id":"main","type":"video","elements":[],"opaque":true},"overlay":[],"audio":[]}}}}]})
}
fn video() -> Value {
    json!({"id":"clip","type":"video","name":"Clip","mediaId":"media","params":{"gain":2},"startTime":120000,"duration":120000,"trimStart":0,"trimEnd":0,"sourceDuration":120000,"effects":[{"id":"fx","opaque":[1,2]}],"vendor":{"preserve":true}})
}
fn command(element: Value, placement: Value) -> Value {
    let mut projection = element.clone();
    let obj = projection.as_object_mut().unwrap();
    obj.retain(|key, _| {
        matches!(
            key.as_str(),
            "id" | "type"
                | "name"
                | "mediaId"
                | "sourceUrl"
                | "params"
                | "startTime"
                | "duration"
                | "trimStart"
                | "trimEnd"
                | "sourceDuration"
        )
    });
    json!({"kind":"timeline.insert","commandId":"insert","sceneId":"s","expectedRevision":0,"payload":{"payloadVersion":1,"element":projection,"elementData":element,"placement":placement}})
}
fn result(doc: &Value, cmd: &Value) -> (Value, Value) {
    match execute_edit_on_document(doc, cmd) {
        EditExecOutcome::Applied { scene_payload, .. } => (scene_payload, json!({})),
        EditExecOutcome::AppliedWithSettings {
            scene_payload,
            project_settings,
            ..
        } => (scene_payload, project_settings),
        EditExecOutcome::Rejected(e) => panic!("rejected: {e:?}"),
    }
}
#[test]
fn first_visual_insert_is_lossless_and_settings_are_one_atomic_outcome() {
    let doc = base();
    let mut cmd = command(video(), json!({"mode":"auto","newTrackId":"new"}));
    cmd["payload"]["mediaMetadata"] = json!({"width":320,"height":180,"fps":30});
    cmd["payload"]["insertionDefaults"] =
        json!({"params":{"gain":1,"provided":true},"canvasSize":{"width":640,"height":360}});
    let (scene, settings) = result(&doc, &cmd);
    let clip = &scene["tracks"]["main"]["elements"][0];
    assert_eq!(clip["startTime"], 0);
    assert_eq!(clip["effects"], video()["effects"]);
    assert_eq!(clip["vendor"], video()["vendor"]);
    assert_eq!(clip["params"], json!({"gain":2,"provided":true}));
    assert_eq!(
        settings,
        json!({"frameRateNumerator":30,"renderSettings":{"width":640,"height":360,"originalCanvasSize":{"width":640,"height":360},"background":{"type":"color","color":"#123456"}}})
    );
    assert_eq!(doc, base());
}
#[test]
fn auto_overlap_creates_track_and_explicit_overlap_stays_on_target() {
    let mut doc = base();
    let mut first = video();
    first["id"] = json!("existing");
    first["startTime"] = json!(120000);
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"] = json!([first]);
    let (scene, settings) = result(
        &doc,
        &command(video(), json!({"mode":"auto","newTrackId":"new"})),
    );
    assert!(settings.as_object().unwrap().is_empty());
    assert_eq!(scene["tracks"]["overlay"][0]["id"], "new");
    assert_eq!(
        scene["tracks"]["overlay"][0]["elements"][0]["startTime"],
        120000
    );
    let (scene, _) = result(
        &doc,
        &command(video(), json!({"mode":"explicit","trackId":"main"})),
    );
    assert_eq!(
        scene["tracks"]["main"]["elements"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(scene["tracks"]["main"]["elements"][1]["startTime"], 0);
}
#[test]
fn full_graphic_and_gauge_fields_survive_and_ids_collide_scene_wide() {
    for kind in [
        "graphic",
        "sticker",
        "gauge",
        "text",
        "effect",
        "template-clip",
    ] {
        let mut data = video();
        data["type"] = json!(kind);
        data["params"] = json!({"content":"hello"});
        data["definitionId"] = json!("shape");
        data["stickerId"] = json!("sticker");
        data["gaugeId"] = json!("gauge");
        data["effectType"] = json!("blur");
        data["templateScene"] = json!({"opaque":true});
        let (scene, _) = result(
            &base(),
            &command(data.clone(), json!({"mode":"auto","newTrackId":"new"})),
        );
        if kind == "template-clip" {
            let mut expected = data.clone();
            expected["startTime"] = json!(0);
            assert_eq!(scene["tracks"]["main"]["elements"][0], expected);
        } else {
            assert_eq!(scene["tracks"]["overlay"][0]["elements"][0], data);
        }
        let mut doc = base();
        doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"] =
            json!([data.clone()]);
        assert!(matches!(
            execute_edit_on_document(
                &doc,
                &command(data, json!({"mode":"auto","newTrackId":"new"}))
            ),
            EditExecOutcome::Rejected(_)
        ));
    }
}
#[test]
fn touching_endpoints_reuse_track_and_later_visual_does_not_reset_settings() {
    let mut doc = base();
    let mut first = video();
    first["id"] = json!("first");
    first["startTime"] = json!(0);
    doc["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["elements"] = json!([first]);
    let mut cmd = command(video(), json!({"mode":"auto","newTrackId":"new"}));
    cmd["payload"]["mediaMetadata"] = json!({"width":320,"height":180,"fps":25});
    let (scene, settings) = result(&doc, &cmd);
    assert!(scene["tracks"]["overlay"].as_array().unwrap().is_empty());
    assert_eq!(scene["tracks"]["main"]["elements"][1]["startTime"], 120000);
    assert_eq!(settings, json!({}));
}
#[test]
fn invalid_payload_and_batch_later_failure_never_publish_insert_or_settings() {
    for invalid in [
        json!(null),
        json!({"mode":"auto","newTrackId":"new","trackType":"audio"}),
        json!({"mode":"explicit","trackId":"missing"}),
    ] {
        assert!(matches!(
            execute_edit_on_document(&base(), &command(video(), invalid)),
            EditExecOutcome::Rejected(_)
        ));
    }
    let mut cmd = command(video(), json!({"mode":"auto","newTrackId":"new"}));
    cmd["payload"]["mediaMetadata"] = json!({"width":320,"height":180,"fps":29.97002997});
    let batch = json!({"kind":"timeline.batch","commandId":"batch","sceneId":"s","payload":{"payloadVersion":1,"operations":[{"kind":"timeline.insert","payload":cmd["payload"]},{"kind":"timeline.delete","payload":{"payloadVersion":1,"elementId":"missing"}}]}});
    let doc = base();
    assert!(matches!(
        execute_edit_on_document(&doc, &batch),
        EditExecOutcome::Rejected(_)
    ));
    assert_eq!(doc, base());
}

#[test]
fn empty_names_and_unicode_survive_but_mixed_case_pixel_urls_reject() {
    let mut data = video();
    data["type"] = json!("text");
    data["name"] = json!("");
    data["params"] = json!({"content":"中文文字"});
    let (scene, _) = result(
        &base(),
        &command(data.clone(), json!({"mode":"auto","newTrackId":"new"})),
    );
    assert_eq!(scene["tracks"]["overlay"][0]["elements"][0], data);
    data["opaque"] = json!({"poster":"DaTa:IMAGE/png;base64,AAAA"});
    assert!(matches!(
        execute_edit_on_document(
            &base(),
            &command(data, json!({"mode":"auto","newTrackId":"new"}))
        ),
        EditExecOutcome::Rejected(_)
    ));
}

#[test]
fn image_preserves_existing_original_canvas_and_audio_does_not_set_project_video_policy() {
    let mut document = base();
    document["renderSettings"]["originalCanvasSize"] = json!({"width":2048,"height":1024});
    let mut image = video();
    image["type"] = json!("image");
    let mut intent = command(image, json!({"mode":"auto","newTrackId":"unused"}));
    intent["payload"]["mediaMetadata"] = json!({"width":320,"height":180,"fps":24});
    let (_, settings) = result(&document, &intent);
    assert_eq!(
        settings,
        json!({"renderSettings":{"width":320,"height":180,"background":{"type":"color","color":"#123456"},"originalCanvasSize":{"width":2048,"height":1024}}})
    );
    for source in ["upload", "library"] {
        let mut audio = video();
        audio["type"] = json!("audio");
        audio["sourceType"] = json!(source);
        if source == "library" {
            audio.as_object_mut().unwrap().remove("mediaId");
            audio["sourceUrl"] = json!("https://example.invalid/audio.mp3");
        }
        let mut intent = command(
            audio.clone(),
            json!({"mode":"auto","newTrackId":"audio-new"}),
        );
        intent["payload"]["mediaMetadata"] = json!({"width":320,"height":180,"fps":24});
        intent["payload"]["insertionDefaults"] =
            json!({"params":{"provided":true},"canvasSize":{"width":640,"height":360}});
        let (scene, settings) = result(&base(), &intent);
        assert_eq!(settings, json!({}));
        assert_eq!(scene["tracks"]["audio"][0]["elements"][0], audio);
        assert_eq!(scene["tracks"]["audio"][0]["id"], "audio-new");
    }
}
