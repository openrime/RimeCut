use rimecut_timeline::scene_frame::{
    SceneFrameRequest, build_scene_frame, collect_scene_video_instances,
};
use serde_json::json;
use std::collections::HashMap;

fn inventory(payload: &serde_json::Value) -> HashMap<String, String> {
    collect_scene_video_instances(payload)
        .expect("inventory collects")
        .into_iter()
        .map(|instance| (instance.instance_key, instance.media_id))
        .collect()
}

fn request(payload: serde_json::Value, time: i64) -> SceneFrameRequest {
    serde_json::from_value(json!({
        "payload": payload,
        "time": time,
        "width": 640,
        "height": 360,
        "background": {"type":"solid", "color":"#123456"},
        "media": {"clip": {"width": 1280, "height": 720, "rotation": 0}},
        "contributions": {}
    }))
    .expect("valid frame request")
}

fn video(id: &str, media_id: &str, start: i64, trim_start: i64) -> serde_json::Value {
    json!({"id":id,"type":"video","mediaId":media_id,"startTime":start,"duration":120000,"trimStart":trim_start,"trimEnd":trim_start + 120000,"params":{"transform.positionX":10,"transform.positionY":-5,"transform.scaleX":1.0,"transform.scaleY":1.0,"transform.rotate":15,"opacity":0.5,"blendMode":"screen"}})
}

fn scene(main: Vec<serde_json::Value>) -> serde_json::Value {
    json!({"id":"scene","tracks":{"main":{"id":"main","type":"video","elements":main,"transitions":[]},"overlay":[],"audio":[]}})
}

#[test]
fn descriptor_uses_requested_tick_and_resolved_numeric_geometry() {
    let output = build_scene_frame(&request(scene(vec![video("clip-a", "clip", 0, 0)]), 60000))
        .expect("frame builds");
    assert_eq!(output.frame.items.len(), 1);
    assert_eq!(output.textures[0].source_time, Some(60000.into()));
    assert_eq!(output.textures[0].local_time, 60000);
    let serialized = serde_json::to_value(&output.frame).expect("frame serializes");
    assert_eq!(serialized["items"][0]["transform"]["centerX"], 330.0);
    assert_eq!(serialized["items"][0]["transform"]["centerY"], 175.0);
    assert_eq!(serialized["items"][0]["opacity"], 0.5);
    assert_eq!(serialized["items"][0]["blendMode"], "screen");
}

#[test]
fn source_and_occurrence_identity_split_duplicate_media() {
    let output = build_scene_frame(&request(
        scene(vec![video("a", "clip", 0, 0), video("b", "clip", 0, 100)]),
        100,
    ))
    .expect("frame builds");
    assert_eq!(output.textures.len(), 2);
    assert_ne!(output.textures[0].id, output.textures[1].id);
    assert_ne!(
        output.textures[0].occurrence_id,
        output.textures[1].occurrence_id
    );
    assert_ne!(
        output.textures[0].source_time,
        output.textures[1].source_time
    );
}

#[test]
fn source_texture_identity_is_stable_across_adjacent_frames() {
    let first = build_scene_frame(&request(scene(vec![video("clip-a", "clip", 0, 0)]), 60000))
        .expect("first frame builds");
    let second = build_scene_frame(&request(scene(vec![video("clip-a", "clip", 0, 0)]), 61000))
        .expect("second frame builds");
    assert_eq!(first.textures[0].id, second.textures[0].id);
    assert_ne!(
        first.textures[0].source_time,
        second.textures[0].source_time
    );
}

#[test]
fn text_texture_content_changes_only_when_its_pixels_can_change() {
    let mut payload = scene(vec![]);
    payload["tracks"]["overlay"] = json!([{
        "id": "titles", "type": "text", "elements": [{
            "id": "title", "type": "text", "startTime": 0,
            "duration": 120000, "trimStart": 0, "trimEnd": 0,
            "params": {"content": "Static title", "fontSize": 15, "color": "#ffffff"}
        }]
    }]);
    let recipe_at = |payload: &serde_json::Value, time| {
        build_scene_frame(&request(payload.clone(), time))
            .expect("text frame")
            .textures
            .into_iter()
            .find(|texture| texture.kind == "text")
            .expect("text texture")
            .recipe
            .expect("text recipe")
    };
    assert_eq!(
        recipe_at(&payload, 0),
        recipe_at(&payload, 60000),
        "static titles must retain their texture content identity during playback"
    );

    payload["tracks"]["overlay"][0]["elements"][0]["textAnimation"] = json!({
        "entrance": {"type": "typewriter", "duration": 60000,
            "stagger": 0, "unit": "character", "easing": [0, 0, 1, 1]}
    });
    assert_ne!(
        recipe_at(&payload, 0),
        recipe_at(&payload, 60000),
        "character animation must still invalidate the texture as time advances"
    );

    payload["tracks"]["overlay"][0]["elements"][0]["textAnimation"] = serde_json::Value::Null;
    payload["tracks"]["overlay"][0]["elements"][0]["animations"] = json!({
        "color": {"keys": [{"time": 0, "value": "#ff0000", "segmentToNext": "linear"},
            {"time": 60000, "value": "#0000ff", "segmentToNext": "linear"}]}
    });
    assert_ne!(
        recipe_at(&payload, 0),
        recipe_at(&payload, 60000),
        "sampled text style changes must not reuse stale pixels"
    );
}

#[test]
fn mask_transition_audio_and_animated_params_are_authoritative() {
    let mut a = video("a", "clip", 0, 0);
    a["masks"] = json!([{ "id":"mask", "type":"ellipse", "params":{"feather":0,"strokeWidth":0,"rotation":0,"centerX":0,"centerY":0,"width":1,"height":1,"scale":1,"inverted":true}}]);
    a["animations"] = json!({"transform.positionX":{"keys":[{"time":0,"value":10,"segmentToNext":"linear"},{"time":60000,"value":40,"segmentToNext":"linear"}]}});
    let mut b = video("b", "clip", 120000, 0);
    b["isSourceAudioEnabled"] = json!(true);
    let payload = json!({"id":"scene","tracks":{"main":{"id":"main","type":"video","elements":[a,b],"transitions":[{"id":"cut","type":"crossfade","enabled":true,"duration":30000,"elementAId":"a","elementBId":"b","params":{}}]},"overlay":[],"audio":[]}});
    let output = build_scene_frame(&request(payload, 110000)).expect("frame builds");
    let frame = serde_json::to_value(&output.frame).expect("frame serializes");
    assert!(
        frame["items"]
            .as_array()
            .expect("items")
            .iter()
            .any(|item| item["type"] == "transition")
    );
    assert!(
        frame["items"]
            .as_array()
            .expect("items")
            .iter()
            .any(|item| item["layerA"]["masks"]
                .as_array()
                .is_some_and(|masks| !masks.is_empty()))
    );
    assert!(!output.audio.is_empty());
    assert_eq!(frame["items"][0]["layerA"]["transform"]["centerX"], 360.0);
}

#[test]
fn scene_frame_keeps_every_mask_in_the_descriptor_and_texture_set() {
    let mut clip = video("clip", "clip", 0, 0);
    clip["masks"] = json!([
        {"id":"left", "type":"rectangle", "params":{"centerX":-0.25,"width":0.5,"height":1,"feather":0,"strokeWidth":0,"inverted":false}},
        {"id":"right", "type":"ellipse", "params":{"centerX":0.25,"width":0.5,"height":1,"feather":4,"strokeWidth":0,"inverted":true}}
    ]);
    let output = build_scene_frame(&request(scene(vec![clip]), 1)).expect("masked frame");
    let frame = serde_json::to_value(&output.frame).expect("frame serializes");
    assert_eq!(frame["items"][0]["masks"].as_array().map(Vec::len), Some(2));
    assert_eq!(
        frame["items"][0]["masks"][0]["textureId"],
        "mask:main/clip/left"
    );
    assert_eq!(
        frame["items"][0]["masks"][1]["textureId"],
        "mask:main/clip/right"
    );
    assert_eq!(frame["items"][0]["masks"][1]["feather"], 4.0);
    assert_eq!(frame["items"][0]["masks"][1]["inverted"], true);
    assert_eq!(
        output
            .textures
            .iter()
            .filter(|texture| texture.kind == "mask-shape")
            .count(),
        2
    );
}

#[test]
fn unknown_extensions_are_preserved_and_isolated() {
    let unknown = json!({"id":"future","type":"future-plugin","startTime":0,"duration":120000,"trimStart":0,"trimEnd":120000,"params":{"plugin":{"opaque":true}}});
    let mut known = video("known", "clip", 0, 0);
    known["vendorExtension"] = json!({"unparsed": [1, 2, 3]});
    let output =
        build_scene_frame(&request(scene(vec![unknown, known]), 1)).expect("unknown is nonfatal");
    assert_eq!(output.frame.items.len(), 1);
    assert!(
        output
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.occurrence_id == "main/future")
    );
    assert_eq!(
        output.textures[0].params["vendorExtension"]["unparsed"],
        json!([1, 2, 3])
    );
}

#[test]
fn nested_templates_keep_group_transform_trim_overrides_and_qualified_sources() {
    let nested = scene(vec![video("child", "clip", 0, 0)]);
    let clip = json!({"id":"template","type":"template-clip","startTime":1000,"duration":120000,
        "trimStart":500,"trimEnd":0,"params":{"transform.scaleX":1.5,"opacity":0.5},
        "templateScene":nested,"textOverrides":{},"mediaOverrides":{"child":"replacement"},
        "mediaTrimStartOverrides":{"child":200}});
    let mut req = request(scene(vec![clip]), 1100);
    req.media.insert(
        "replacement".into(),
        rimecut_timeline::SceneFrameMedia {
            width: 1280,
            height: 720,
            rotation: 0.0,
        },
    );
    let output = build_scene_frame(&req).expect("recursive group");
    let group = output
        .textures
        .iter()
        .find(|texture| texture.kind == "scene")
        .expect("offscreen group");
    let nested = group.scene.as_ref().expect("evaluated nested output");
    assert_eq!(nested.frame.clear.color, [0.0; 4]);
    let child = nested
        .textures
        .iter()
        .find(|texture| texture.media_id.is_some())
        .expect("child source");
    assert_eq!(child.occurrence_id, "main/template/main/child");
    assert_eq!(child.media_id.as_deref(), Some("replacement"));
    assert_eq!(child.source_time, Some(800.into()));
    let frame = serde_json::to_value(output.frame).expect("frame JSON");
    assert_eq!(frame["items"][0]["transform"]["width"], 960.0);
    assert_eq!(frame["items"][0]["opacity"], 0.5);
    let metadata = rimecut_timeline::resolve_scene_frame_metadata(&req).expect("metadata");
    let child = metadata
        .entries
        .iter()
        .find(|entry| entry.occurrence_id == "main/template/main/child")
        .expect("child metadata");
    assert_eq!(child.raw["mediaId"], "replacement");
    assert_eq!(child.source_time, Some(800.into()));
}

#[test]
fn blur_background_covers_from_the_same_source_before_foreground_and_effects() {
    let mut req = request(scene(vec![video("clip-a", "clip", 0, 0)]), 60000);
    req.media.insert(
        "clip".into(),
        rimecut_timeline::SceneFrameMedia {
            width: 400,
            height: 400,
            rotation: 0.0,
        },
    );
    req.background = Some(json!({"type":"blur","blurIntensity":40}));
    let output = build_scene_frame(&req).expect("blur frame");
    let frame = serde_json::to_value(output.frame).expect("frame JSON");
    assert_eq!(
        frame["items"][0]["textureId"],
        frame["items"][1]["textureId"]
    );
    assert_eq!(frame["items"][0]["transform"]["width"], 640.0);
    assert_eq!(frame["items"][0]["transform"]["height"], 640.0);
    assert_eq!(
        frame["items"][0]["effectPassGroups"][0][0]["shader"],
        "gaussian-blur"
    );
    let direction: Vec<f64> =
        frame["items"][0]["effectPassGroups"][0][1]["uniforms"]["u_direction"]
            .as_array()
            .expect("blur direction")
            .iter()
            .map(|value| value.as_f64().expect("direction component"))
            .collect();
    assert_eq!(direction, vec![0.0, 1.0]);
    assert_eq!(output.textures.len(), 1);
}

#[test]
fn graphic_source_is_square_contained_and_complex_mask_is_not_dropped() {
    let payload = json!({"id":"scene","tracks":{"main":{"id":"main","type":"video","elements":[]},
        "overlay":[{"id":"graphics","type":"graphic","elements":[{"id":"shape","type":"graphic",
        "definitionId":"star","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"params":{"fill":"#ff0000"},
        "masks":[{"id":"outline","type":"freeform","params":{"points":[{"x":0,"y":0},{"x":1,"y":0},{"x":0.5,"y":1}],"closed":true,"feather":3,"inverted":true,"strokeWidth":2,"strokeColor":"#ffffff"}}]}]}],"audio":[]}});
    let output = build_scene_frame(&request(payload, 1)).expect("masked graphic");
    let frame = serde_json::to_value(output.frame).expect("frame JSON");
    assert_eq!(frame["items"][0]["transform"]["width"], 360.0);
    assert_eq!(frame["items"][0]["masks"][0]["feather"], 3.0);
    assert_eq!(frame["items"][0]["masks"][0]["inverted"], true);
    assert_eq!(
        output
            .textures
            .iter()
            .find(|texture| texture.kind == "graphic")
            .expect("graphic")
            .recipe
            .as_ref()
            .expect("recipe")["definitionId"],
        "star"
    );
    assert!(output.textures.iter().any(|texture| {
        texture
            .recipe
            .as_ref()
            .and_then(|recipe| recipe.get("strokeOnly"))
            .and_then(serde_json::Value::as_bool)
            == Some(true)
    }));
}

#[test]
fn nested_transition_callbacks_use_qualified_identity_and_child_time() {
    let mut child = scene(vec![
        video("a", "clip", 0, 0),
        video("b", "clip", 120000, 0),
    ]);
    child["tracks"]["main"]["transitions"] = json!([{
        "id":"cut", "type":"transition-fade", "enabled":true, "duration":30000,
        "elementAId":"a", "elementBId":"b", "params":{}
    }]);
    let template = |id, trim| {
        json!({"id":id, "type":"template-clip", "startTime":0,
        "duration":240000, "trimStart":trim, "trimEnd":0, "params":{},
        "templateScene":child, "textOverrides":{}, "mediaOverrides":{}})
    };
    let mut request = request(
        scene(vec![template("first", 0), template("second", 5000)]),
        110000,
    );
    let metadata = serde_json::to_value(
        rimecut_timeline::resolve_scene_frame_metadata(&request).expect("nested callback metadata"),
    )
    .expect("metadata JSON");
    let callbacks: std::collections::HashMap<String, f64> = metadata["entries"]
        .as_array()
        .expect("metadata entries")
        .iter()
        .filter_map(|entry| {
            let transition = entry.get("transition")?;
            Some((
                transition["occurrenceId"].as_str()?.to_owned(),
                transition["progress"].as_f64()?,
            ))
        })
        .collect();
    assert_eq!(
        callbacks.len(),
        2,
        "identical nested transition IDs need independent callbacks"
    );
    assert!((callbacks["transition:main/first/main/cut"] - 2.0 / 3.0).abs() < 1e-9);
    assert!((callbacks["transition:main/second/main/cut"] - 5.0 / 6.0).abs() < 1e-9);
    request.contributions = serde_json::Value::Object(
        callbacks
            .into_iter()
            .map(|(key, progress)| {
                (
                    key,
                    json!({"shader":if progress < 0.75 { "provider-a" } else { "provider-b" }}),
                )
            })
            .collect(),
    );
    let output = build_scene_frame(&request).expect("nested provider composition");
    let shaders: Vec<_> = output
        .textures
        .iter()
        .filter_map(|texture| texture.scene.as_ref())
        .map(|nested| {
            serde_json::to_value(&nested.frame).expect("nested frame")["items"][0]["shader"].clone()
        })
        .collect();
    assert_eq!(shaders, vec![json!("provider-a"), json!("provider-b")]);
}

fn template_clip(
    id: &str,
    child: serde_json::Value,
    media_overrides: serde_json::Value,
) -> serde_json::Value {
    json!({"id":id, "type":"template-clip", "startTime":0, "duration":240000,
        "trimStart":0, "trimEnd":0, "params":{}, "templateScene":child,
        "textOverrides":{}, "mediaOverrides":media_overrides,
        "mediaTrimStartOverrides":{}})
}

#[test]
fn video_inventory_maps_occurrence_identity_to_overridden_sources() {
    let inner = scene(vec![video("leaf", "leaf-orig", 0, 0)]);
    let nested = template_clip("nested", inner, json!({"leaf":"leaf-replaced"}));
    let template = json!({"id":"tpl","tracks":{
        "main":{"id":"main","type":"video","elements":[video("child","orig-child",0,0), nested],"transitions":[]},
        "overlay":[{"id":"extra","type":"video","elements":[video("extra","extra-media",0,0)]}],
        "audio":[]}});
    let payload = scene(vec![
        template_clip("first", template.clone(), json!({"child":"first-media"})),
        template_clip("second", template.clone(), json!({"child":"second-media"})),
    ]);

    let collected = collect_scene_video_instances(&payload).expect("inventory collects");
    let instances: HashMap<String, String> = collected
        .iter()
        .map(|instance| (instance.instance_key.clone(), instance.media_id.clone()))
        .collect();
    let expected: HashMap<String, String> = [
        ("main/first/main/child", "first-media"),
        ("main/first/extra/extra", "extra-media"),
        ("main/first/main/nested/main/leaf", "leaf-replaced"),
        ("main/second/main/child", "second-media"),
        ("main/second/extra/extra", "extra-media"),
        ("main/second/main/nested/main/leaf", "leaf-replaced"),
    ]
    .into_iter()
    .map(|(key, media)| (key.to_owned(), media.to_owned()))
    .collect();
    assert_eq!(
        instances, expected,
        "every occurrence owns its overridden source"
    );
    assert!(
        !instances
            .values()
            .any(|media| media == "orig-child" || media == "leaf-orig"),
        "overrides replace the authored child sources instead of adding to them"
    );

    let child = collected
        .iter()
        .find(|instance| instance.instance_key == "main/first/main/child")
        .expect("root occurrence entry");
    assert_eq!(
        (
            child.track_id.as_str(),
            child.element_id.as_str(),
            child.parent_occurrence_id.as_str()
        ),
        ("main", "child", "main/first"),
        "raw authorship resolves the same decoder key"
    );
    let leaf = collected
        .iter()
        .find(|instance| instance.instance_key == "main/second/main/nested/main/leaf")
        .expect("nested occurrence entry");
    assert_eq!(
        (
            leaf.track_id.as_str(),
            leaf.element_id.as_str(),
            leaf.parent_occurrence_id.as_str()
        ),
        ("main", "leaf", "main/second/main/nested"),
        "nested entries carry the enclosing occurrence"
    );
}

#[test]
fn video_inventory_injects_main_media_only_when_main_has_no_visual_source() {
    let empty_main = json!({"id":"tpl","tracks":{
        "main":{"id":"main","type":"video","elements":[],"transitions":[]},
        "overlay":[{"id":"extra","type":"video","elements":[video("overlay","overlay-media",0,0)]}],
        "audio":[]}});
    let with_main = json!({"id":"plain","tracks":{
        "main":{"id":"main","type":"video","elements":[video("child","orig-child",0,0)],"transitions":[]},
        "overlay":[],"audio":[]}});
    let payload = scene(vec![
        template_clip(
            "tpl",
            empty_main,
            json!({"__main_media__":"injected-media"}),
        ),
        template_clip(
            "plain",
            with_main,
            json!({"__main_media__":"ignored-media"}),
        ),
    ]);

    let instances = inventory(&payload);
    let expected: HashMap<String, String> = [
        ("main/tpl/main/__main_media__", "injected-media"),
        ("main/tpl/extra/overlay", "overlay-media"),
        ("main/plain/main/child", "orig-child"),
    ]
    .into_iter()
    .map(|(key, media)| (key.to_owned(), media.to_owned()))
    .collect();
    assert_eq!(
        instances, expected,
        "injected main media mirrors the frame-owner override rules"
    );
}

#[test]
fn video_inventory_escapes_parts_and_rejects_duplicate_identities() {
    let payload = json!({"id":"scene","tracks":{
        "main":{"id":"main","type":"video","elements":[
            video("a/b","slash",0,0),
            video("a~1b","tilde",0,0),
        ],"transitions":[]},
        "overlay":[
            {"id":"track/1","type":"video","elements":[video("clip","tracked",0,0)]},
            {"id":"track/2","type":"video","elements":[video("clip","tracked-again",0,0)]}
        ],
        "audio":[]}});
    let collected = collect_scene_video_instances(&payload).expect("inventory collects");
    let instances: HashMap<String, String> = collected
        .iter()
        .map(|instance| (instance.instance_key.clone(), instance.media_id.clone()))
        .collect();
    let expected: HashMap<String, String> = [
        ("main/a~1b", "slash"),
        ("main/a~01b", "tilde"),
        ("track~11/clip", "tracked"),
        ("track~12/clip", "tracked-again"),
    ]
    .into_iter()
    .map(|(key, media)| (key.to_owned(), media.to_owned()))
    .collect();
    assert_eq!(
        instances, expected,
        "escaped ids match the frame owner's qualified identity"
    );
    assert!(
        collected
            .iter()
            .all(|instance| instance.parent_occurrence_id.is_empty()),
        "root-scene entries carry no enclosing occurrence"
    );
    let escaped = collected
        .iter()
        .find(|instance| instance.element_id == "a/b")
        .expect("escaped element entry");
    assert_eq!(
        (escaped.track_id.as_str(), escaped.instance_key.as_str()),
        ("main", "main/a~1b"),
        "raw element ids round-trip through the qualified key"
    );
    let cross_track = collected
        .iter()
        .find(|instance| instance.instance_key == "track~12/clip")
        .expect("second track entry");
    assert_eq!(
        (
            cross_track.track_id.as_str(),
            cross_track.element_id.as_str()
        ),
        ("track/2", "clip"),
        "same element id on another track keeps its own occurrence"
    );

    let frame = build_scene_frame(&request(payload.clone(), 1)).expect("escaped scene builds");
    let frame_ids: std::collections::HashSet<&str> = frame
        .textures
        .iter()
        .filter(|texture| matches!(texture.kind.as_str(), "video" | "image"))
        .map(|texture| texture.occurrence_id.as_str())
        .collect();
    let inventory_ids: std::collections::HashSet<&str> =
        instances.keys().map(String::as_str).collect();
    assert_eq!(
        frame_ids, inventory_ids,
        "inventory keys are the frame owner's texture occurrence ids"
    );

    let duplicate = json!({"id":"scene","tracks":{
        "main":{"id":"main","type":"video","elements":[video("dup","one",0,0), video("dup","two",0,0)],"transitions":[]},
        "overlay":[],"audio":[]}});
    let error =
        collect_scene_video_instances(&duplicate).expect_err("duplicate identities are rejected");
    assert!(
        error
            .to_string()
            .contains("duplicate video instance identity main/dup"),
        "duplicate rejection names the qualified identity, got {error}"
    );
}
