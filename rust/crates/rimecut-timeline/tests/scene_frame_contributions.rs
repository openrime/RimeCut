//! Consumer-visible frame parity regressions for host contributions and
//! resolver-owned geometry:
//!
//! - pre-transform passes produce a `width x height` processed canvas, so the
//!   layer quad and its masks must use canvas dimensions (authored transform
//!   scale/rotation/position still apply);
//! - gauges and stickers contain-fit their intrinsic source dimensions
//!   (e.g. the built-in grade gauge is 512x200, not a square);
//! - enabled clip effects that no provider handled are diagnosed instead of
//!   silently rendering without them, while a host that evaluated zero
//!   passes can say so explicitly;
//! - ordinary Web contributions still flow into the descriptor.

use rimecut_timeline::scene_frame::{build_scene_frame, SceneFrameOutput, SceneFrameRequest};
use serde_json::{json, Value};

fn request(payload: Value, contributions: Value) -> SceneFrameRequest {
    serde_json::from_value(json!({
        "payload": payload,
        "time": 1,
        "width": 640,
        "height": 360,
        "background": {"type":"solid", "color":"#000000"},
        "media": {
            "clip": {"width": 1280, "height": 640, "rotation": 0},
            "telemetry": {"width": 1920, "height": 1080, "rotation": 0}
        },
        "contributions": contributions
    }))
    .expect("valid frame request")
}

fn scene(elements: Value, track_type: &str) -> Value {
    json!({"id":"scene","tracks":{
        "main":{"id":"main","type":"video","elements":[],"transitions":[]},
        "overlay":[{"id":"graphics","type":track_type,"elements":elements}],
        "audio":[]
    }})
}

fn main_scene(elements: Value) -> Value {
    json!({"id":"scene","tracks":{
        "main":{"id":"main","type":"video","elements":elements,"transitions":[]},
        "overlay":[],"audio":[]
    }})
}

fn transformed_video(effects: Option<Value>) -> Value {
    let mut clip = json!({
        "id":"clip","type":"video","mediaId":"clip",
        "startTime":0,"duration":120000,"trimStart":0,"trimEnd":120000,
        "params":{
            "transform.positionX":10.0,"transform.positionY":-5.0,
            "transform.scaleX":1.5,"transform.scaleY":1.5,"transform.rotate":15.0,
            "opacity":1.0,"blendMode":"normal"
        },
        "masks":[{"id":"frame","type":"rectangle","params":{
            "feather":0,"strokeWidth":0,"rotation":0,"scale":1,
            "centerX":0,"centerY":0,"width":0.5,"height":0.5,"inverted":false
        }}]
    });
    if let Some(effects) = effects {
        clip["effects"] = effects;
    }
    clip
}

fn frame_json(output: &SceneFrameOutput) -> Value {
    serde_json::to_value(&output.frame).expect("frame serializes")
}

fn first_layer(frame: &Value) -> &Value {
    frame["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|item| item["type"] == "layer")
        .expect("layer item")
}

fn mask_recipe(output: &SceneFrameOutput) -> Value {
    output
        .textures
        .iter()
        .find(|texture| texture.kind == "mask-shape")
        .and_then(|texture| texture.recipe.clone())
        .expect("mask-shape recipe")
}

#[test]
fn processed_canvas_drives_quad_and_mask_geometry_with_authored_transform() {
    let contribution = json!({
        "main/clip": {
            "preTransformPasses": [{"shader":"panorama-projection","uniforms":{}}]
        }
    });
    let output = build_scene_frame(&request(
        main_scene(json!([transformed_video(None)])),
        contribution,
    ))
    .expect("pre-transformed frame builds");
    let frame = frame_json(&output);
    let transform = &first_layer(&frame)["transform"];
    // Contain-fit against the processed 640x360 canvas: authored 1.5 scale
    // survives, while the source's 2:1 aspect must NOT compress/letterbox it.
    assert_eq!(transform["width"], json!(960.0));
    assert_eq!(transform["height"], json!(540.0));
    assert_eq!(transform["centerX"], json!(330.0));
    assert_eq!(transform["centerY"], json!(175.0));
    assert_eq!(transform["rotationDegrees"], json!(15.0));

    let mask = mask_recipe(&output);
    assert_eq!(mask["x"], json!(480.0));
    assert_eq!(mask["y"], json!(270.0));
    assert_eq!(mask["maskWidth"], json!(480.0));
    assert_eq!(mask["maskHeight"], json!(270.0));
}

#[test]
fn capture_only_pre_transform_keeps_the_media_quad() {
    let contribution = json!({
        "main/clip": {
            "preTransformPasses": [{
                "shader":"panorama-capture","captureOnly":true,"captureId":"pose"
            }]
        }
    });
    let output = build_scene_frame(&request(
        main_scene(json!([transformed_video(None)])),
        contribution,
    ))
    .expect("capture-only frame builds");
    let frame = frame_json(&output);
    let transform = &first_layer(&frame)["transform"];
    // A capture tap does not resize the source; the media quad stays 2:1.
    assert_eq!(transform["width"], json!(960.0));
    assert_eq!(transform["height"], json!(480.0));
}

#[test]
fn gauge_and_sticker_use_intrinsic_source_dimensions() {
    let gauge = json!({
        "id":"grade","type":"gauge","gaugeId":"gauge-grade","mediaId":"telemetry",
        "startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,
        "bindings":{},"unitSystem":"metric","params":{}
    });
    let sticker = json!({
        "id":"arrow","type":"sticker","stickerId":"sticker:arrow",
        "intrinsicWidth":400,"intrinsicHeight":100,
        "startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"params":{}
    });
    let contributions = json!({
        "graphics/grade": {"intrinsicSize": {"width": 512, "height": 200}}
    });
    let output = build_scene_frame(&request(
        scene(json!([gauge, sticker]), "graphic"),
        contributions,
    ))
    .expect("graphic frame builds");
    let frame = frame_json(&output);
    let layers = frame["items"].as_array().expect("items");
    let layer_for = |element: &str| {
        layers
            .iter()
            .find(|item| {
                item["textureId"]
                    .as_str()
                    .is_some_and(|id| id.contains(element))
            })
            .expect("layer for element")
    };
    let gauge_transform = &layer_for("/grade:")["transform"];
    // 512x200 contain-fit in 640x360: 1.25x -> 640x250, not a square 512.
    assert_eq!(gauge_transform["width"], json!(640.0));
    assert_eq!(gauge_transform["height"], json!(250.0));
    let sticker_transform = &layer_for("/arrow:")["transform"];
    // 400x100 contain-fit: 1.6x -> 640x160 (authored intrinsic dims).
    assert_eq!(sticker_transform["width"], json!(640.0));
    assert_eq!(sticker_transform["height"], json!(160.0));

    let gauge_texture = output
        .textures
        .iter()
        .find(|texture| texture.kind == "gauge")
        .expect("gauge texture");
    assert_eq!((gauge_texture.width, gauge_texture.height), (512, 200));
    let sticker_texture = output
        .textures
        .iter()
        .find(|texture| texture.kind == "sticker")
        .expect("sticker texture");
    assert_eq!((sticker_texture.width, sticker_texture.height), (400, 100));
}

#[test]
fn telemetry_container_rotation_does_not_rotate_a_gauge_bitmap() {
    for rotation in [90.0, 180.0, 270.0] {
        let gauge = json!({
            "id":"grade","type":"gauge","gaugeId":"gauge-grade","mediaId":"telemetry",
            "startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,
            "bindings":{},"unitSystem":"metric","params":{}
        });
        let mut input = request(
            scene(json!([gauge]), "graphic"),
            json!({
                "graphics/grade": {"intrinsicSize": {"width":512,"height":200}}
            }),
        );
        input.media.get_mut("telemetry").expect("media").rotation = rotation;
        let output = build_scene_frame(&input).expect("gauge frame");
        let frame = frame_json(&output);
        let transform = &first_layer(&frame)["transform"];
        assert_eq!(transform["rotationDegrees"], json!(0.0));
        assert_eq!(transform["flipX"], json!(false));
        assert_eq!(transform["flipY"], json!(false));
    }
}

#[test]
fn enabled_clip_effects_require_a_provider_or_explicit_handling() {
    let authored = json!([{"id":"f1","type":"gaussian-blur","enabled":true,"params":{"radius":4}}]);
    let missing = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(authored.clone()))])),
        json!({}),
    ))
    .expect("frame still evaluates");
    let diagnostic = missing
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.code == "missing-effect-provider")
        .expect("enabled effects without a provider are diagnosed");
    assert_eq!(diagnostic.occurrence_id, "main/clip");
    assert_eq!(diagnostic.raw["effects"][0]["type"], json!("gaussian-blur"));

    let handled = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(authored.clone()))])),
        json!({"main/clip": {"effectsHandled": true}}),
    ))
    .expect("handled frame builds");
    assert!(
        handled
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "missing-effect-provider"),
        "a host that evaluated the effects (even zero passes) is not diagnosed"
    );

    let passes = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(authored.clone()))])),
        json!({"main/clip": {"effectPassGroups": [[{"shader":"gaussian-blur","uniforms":{}}]]}}),
    ))
    .expect("pass frame builds");
    assert!(passes
        .diagnostics
        .iter()
        .all(|diagnostic| diagnostic.code != "missing-effect-provider"));
    assert_eq!(
        first_layer(&frame_json(&passes))["effectPassGroups"][0][0]["shader"],
        json!("gaussian-blur")
    );

    let disabled =
        json!([{"id":"f1","type":"gaussian-blur","enabled":false,"params":{"radius":4}}]);
    let off = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(disabled))])),
        json!({}),
    ))
    .expect("disabled effect frame builds");
    assert!(
        off.diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "missing-effect-provider"),
        "disabled authored effects are not missing implementations"
    );
}

#[test]
fn ordinary_web_contributions_still_reach_the_descriptor() {
    let contributions = json!({
        "main/clip": {
            "effectPassGroups": [[{"shader":"color-adjust","uniforms":{"u_saturation":1.2}}]],
            "preTransformPasses": [{"shader":"panorama-projection","uniforms":{}}],
            "textureParams": {"providerFlag": true},
            "effectsHandled": true
        }
    });
    let output = build_scene_frame(&request(
        main_scene(json!([transformed_video(None)])),
        contributions,
    ))
    .expect("contributed frame builds");
    let frame = frame_json(&output);
    let layer = first_layer(&frame);
    assert_eq!(
        layer["effectPassGroups"][0][0]["shader"],
        json!("color-adjust")
    );
    assert_eq!(
        layer["preTransformPasses"][0]["shader"],
        json!("panorama-projection")
    );
    assert_eq!(
        output
            .textures
            .iter()
            .find(|texture| texture.kind == "video")
            .expect("video texture")
            .params["providerFlag"],
        json!(true)
    );
    assert!(
        output.diagnostics.is_empty(),
        "normal Web contribution has no diagnostics"
    );
    assert_eq!(
        layer["transform"]["height"],
        json!(540.0),
        "processed canvas quad applies with contributions"
    );
}

fn effect_scene(effect: Value) -> Value {
    json!({"id":"scene","tracks":{
        "main":{"id":"main","type":"video","elements":[],"transitions":[]},
        "overlay":[{"id":"effective","type":"effect","elements":[effect]}],
        "audio":[]
    }})
}

fn effect_element(effect_type: &str, params: Value) -> Value {
    json!({"id":"scene-effect","type":"effect","effectType":effect_type,
        "startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"params":params})
}

#[test]
fn builtin_clip_effects_resolve_without_a_host_provider() {
    let authored = json!([{
        "id":"fx","type":"effect-color-monochrome","enabled":true,
        "params":{"color":"#ff8000","intensity":0.25}
    }]);
    let output = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(authored))])),
        json!({}),
    ))
    .expect("builtin clip effect frame builds");
    assert!(
        output
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "missing-effect-provider"),
        "built-in clip effects are evaluated by Rust, not diagnosed as missing"
    );
    let layer = first_layer(&frame_json(&output)).clone();
    let passes = layer["effectPassGroups"][0]
        .as_array()
        .expect("effect passes");
    assert_eq!(passes.len(), 1);
    assert_eq!(passes[0]["shader"], json!("effect-color-monochrome"));
    assert_eq!(passes[0]["uniforms"]["intensity"], json!(0.25));
    let orange = f64::from(128.0_f32 / 255.0);
    assert_eq!(
        passes[0]["uniforms"]["color"],
        json!([1.0, orange, 0.0, 1.0])
    );
    // Sorted uniform names: color first, then intensity.
    assert_eq!(
        passes[0]["packedParams"],
        json!([1.0, orange, 0.0, 1.0, 0.25])
    );
}

#[test]
fn builtin_clip_effect_uses_sampled_params_and_handles_zero_blur() {
    let animated = json!([{
        "id":"fx","type":"effect-brightness","enabled":true,"params":{"bright":0.0}
    }]);
    let mut clip = transformed_video(Some(animated));
    clip["animations"] = json!({"effects.fx.params.bright":{"keys":[
        {"time":0,"value":1.0,"segmentToNext":"linear"},
        {"time":60000,"value":0.5,"segmentToNext":"linear"}
    ]}});
    let mut sampled_request = request(main_scene(json!([clip])), json!({}));
    sampled_request.time = 60000;
    let output = build_scene_frame(&sampled_request).expect("sampled builtin effect frame builds");
    let layer = first_layer(&frame_json(&output)).clone();
    assert_eq!(
        layer["effectPassGroups"][0][0]["uniforms"]["bright"],
        json!(0.5),
        "sampled effectParams must drive the shared builtin pass"
    );

    let zero = json!([{"id":"fx","type":"blur","enabled":true,"params":{"intensity":0}}]);
    let output = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(zero))])),
        json!({}),
    ))
    .expect("zero blur frame builds");
    assert!(
        output
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "missing-effect-provider"),
        "a handled zero-pass builtin is not a missing provider"
    );
    let layer = first_layer(&frame_json(&output)).clone();
    assert_eq!(
        layer["effectPassGroups"],
        json!([]),
        "zero blur emits no empty pass group"
    );
}

#[test]
fn builtin_blur_uses_frame_dimensions_for_both_axes() {
    let authored = json!([{"id":"fx","type":"blur","enabled":true,"params":{"intensity":15}}]);
    let output = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(authored.clone()))])),
        json!({}),
    ))
    .expect("blur frame builds");
    let layer = first_layer(&frame_json(&output)).clone();
    let passes = layer["effectPassGroups"][0]
        .as_array()
        .expect("blur passes");
    assert_eq!(
        passes.len(),
        2,
        "640x360 blur stays a single two-axis iteration"
    );
    assert_eq!(passes[0]["uniforms"]["u_sigma"], json!(1.0));
    assert_eq!(passes[1]["uniforms"]["u_sigma"], json!(1.0));
    assert_eq!(passes[1]["uniforms"]["u_direction"], json!([0.0, 1.0]));

    let mut full_hd = request(
        main_scene(json!([transformed_video(Some(authored))])),
        json!({}),
    );
    full_hd.width = 1920;
    full_hd.height = 1080;
    let output = build_scene_frame(&full_hd).expect("full hd blur builds");
    let layer = first_layer(&frame_json(&output)).clone();
    assert_eq!(
        layer["effectPassGroups"][0][0]["uniforms"]["u_sigma"],
        json!(3.0),
        "blur sigma scales with the requested frame resolution"
    );
}

#[test]
fn builtin_effect_track_elements_resolve_and_omit_zero_pass_groups() {
    let output = build_scene_frame(&request(
        effect_scene(effect_element(
            "effect-vignette",
            json!({"vignette":0.25,"vignetteEdge":0.1,"vignetteMix":0.2}),
        )),
        json!({}),
    ))
    .expect("effect track builds");
    assert!(
        output
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "missing-effect-provider"),
        "built-in effect track elements are authoritative in Rust"
    );
    let frame = frame_json(&output);
    let effect = frame["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|item| item["type"] == "sceneEffect")
        .expect("scene effect item");
    assert_eq!(
        effect["effectPassGroups"][0][0]["shader"],
        json!("effect-vignette")
    );
    assert_eq!(
        effect["effectPassGroups"][0][0]["uniforms"]["vignette"],
        json!(0.25)
    );

    let output = build_scene_frame(&request(
        effect_scene(effect_element("blur", json!({"intensity":0}))),
        json!({}),
    ))
    .expect("zero effect track builds");
    assert!(
        output
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "missing-effect-provider"),
        "a handled zero-pass effect track is not a missing provider"
    );
    assert!(
        frame_json(&output)["items"]
            .as_array()
            .expect("items")
            .iter()
            .all(|item| item["type"] != "sceneEffect"),
        "an empty scene effect group is omitted instead of drawing an empty pass chain"
    );
}

#[test]
fn plugin_effect_types_keep_provider_resolution() {
    let authored = json!([{"id":"fx","type":"plugin-grade","enabled":true,"params":{}}]);
    let missing = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(authored.clone()))])),
        json!({}),
    ))
    .expect("unknown plugin effect remains nonfatal");
    assert!(
        missing
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "missing-effect-provider"),
        "unknown effect types still require an explicit provider"
    );

    let provided = build_scene_frame(&request(
        main_scene(json!([transformed_video(Some(authored))])),
        json!({"main/clip": {"effectPassGroups": [[{"shader":"plugin-grade","uniforms":{"grade":1}}]]}}),
    )).expect("provided plugin frame builds");
    assert!(provided
        .diagnostics
        .iter()
        .all(|diagnostic| diagnostic.code != "missing-effect-provider"));
    assert_eq!(
        first_layer(&frame_json(&provided))["effectPassGroups"][0][0]["shader"],
        json!("plugin-grade")
    );

    let track = build_scene_frame(&request(
        effect_scene(effect_element("plugin-grade", json!({}))),
        json!({}),
    ))
    .expect("unknown effect track remains nonfatal");
    assert!(
        track
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "missing-effect-provider"),
        "plugin-owned effect track elements retain the provider diagnostic"
    );
    assert!(frame_json(&track)["items"]
        .as_array()
        .expect("items")
        .iter()
        .all(|item| item["type"] != "sceneEffect"));
}

#[test]
fn metadata_reports_builtin_aux_assets_for_host_materialization() {
    let authored = json!([{
        "id":"fx","type":"effect-lut","enabled":true,
        "params":{"lutFile":"/effects/luts/custom.png","intensity":0.5}
    }]);
    let request = request(
        main_scene(json!([transformed_video(Some(authored))])),
        json!({}),
    );
    let metadata =
        rimecut_timeline::resolve_scene_frame_metadata(&request).expect("metadata resolves");
    let entry = metadata
        .entries
        .iter()
        .find(|entry| entry.occurrence_id == "main/clip")
        .expect("clip metadata");
    assert_eq!(entry.effect_aux_textures.len(), 1);
    assert_eq!(
        entry.effect_aux_textures[0].id,
        "aux:/effects/luts/custom.png"
    );
    assert_eq!(entry.effect_aux_textures[0].url, "/effects/luts/custom.png");

    let output = build_scene_frame(&request).expect("lut frame builds");
    let layer = first_layer(&frame_json(&output)).clone();
    assert_eq!(
        layer["effectPassGroups"][0][0]["shader"],
        json!("effect-lut")
    );
    assert_eq!(
        layer["effectPassGroups"][0][0]["auxTextureId"],
        json!("aux:/effects/luts/custom.png")
    );
}

#[test]
fn cube_lut_builtin_pass_and_asset_reference_are_resolved_by_rust() {
    let authored = json!([{
        "id":"fx","type":"effect-lut","enabled":true,
        "params":{"lutFormat":"cube-3d","lutAssetId":"lut-project-1","intensity":0.5}
    }]);
    let clip_request = request(
        main_scene(json!([transformed_video(Some(authored))])),
        json!({}),
    );
    let clip_metadata =
        rimecut_timeline::resolve_scene_frame_metadata(&clip_request).expect("metadata resolves");
    let clip_entry = clip_metadata
        .entries
        .iter()
        .find(|entry| entry.occurrence_id == "main/clip")
        .expect("clip metadata");
    assert!(
        clip_entry.effect_aux_textures.is_empty(),
        "Cube assets are not image aux URLs"
    );

    let clip_output = build_scene_frame(&clip_request).expect("cube LUT clip frame builds");
    let clip_frame = frame_json(&clip_output);
    let clip_layer = first_layer(&clip_frame);
    assert_eq!(
        clip_layer["effectPassGroups"][0][0]["shader"],
        json!("effect-lut-3d")
    );
    assert_eq!(
        clip_layer["effectPassGroups"][0][0]["lut3dAssetId"],
        json!("lut3d:lut-project-1")
    );
    assert_eq!(
        clip_layer["effectPassGroups"][0][0]["packedParams"],
        json!([0.5])
    );

    let element = effect_element(
        "effect-lut",
        json!({
            "lutFormat":"cube-3d", "lutAssetId":"lut-project-2", "intensity":0.25
        }),
    );
    let independent_request = request(effect_scene(element), json!({}));
    let independent_output =
        build_scene_frame(&independent_request).expect("cube LUT element frame builds");
    let independent_frame = frame_json(&independent_output);
    let effect_item = independent_frame["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "sceneEffect")
        .expect("effect item");
    assert_eq!(
        effect_item["effectPassGroups"][0][0]["shader"],
        json!("effect-lut-3d")
    );
    assert_eq!(
        effect_item["effectPassGroups"][0][0]["lut3dAssetId"],
        json!("lut3d:lut-project-2")
    );
}

fn scaled_mask_clip(id: &str, scale: f64, width: f64, height: f64) -> Value {
    let mut clip = transformed_video(None);
    clip["id"] = json!(id);
    clip["masks"][0]["params"] = json!({
        "feather":0,"strokeWidth":0,"rotation":0,"scale":scale,
        "centerX":0,"centerY":0,"width":width,"height":height,"inverted":false
    });
    clip
}

fn close(actual: &Value, expected: f64) -> bool {
    actual
        .as_f64()
        .is_some_and(|value| (value - expected).abs() < 1e-9)
}

/// Frame recipe geometry must match the authoring `getBoxLikeGeometry`:
/// `max(ratio * scale, MIN_MASK_DIMENSION) * quad`, so an element transform
/// and the authored mask scale each count exactly once.
#[test]
fn mask_recipe_bakes_authored_scale_into_extents_once() {
    let output = build_scene_frame(&request(
        main_scene(json!([scaled_mask_clip("clip", 1.98, 0.2, 0.4)])),
        json!({}),
    ))
    .expect("scaled mask frame builds");
    let transform = first_layer(&frame_json(&output))["transform"].clone();
    let quad_width = transform["width"].as_f64().expect("quad width");
    let quad_height = transform["height"].as_f64().expect("quad height");
    // Media 1280x640 contain-fits 640x360 as 640x320, then the authored 1.5
    // element scale gives the quad the mask extents are normalized against.
    assert_eq!((quad_width, quad_height), (960.0, 480.0));

    let mask = mask_recipe(&output);
    assert!(
        close(&mask["maskWidth"], 0.2 * 1.98 * quad_width),
        "mask width: {}",
        mask["maskWidth"]
    );
    assert!(
        close(&mask["maskHeight"], 0.4 * 1.98 * quad_height),
        "mask height: {}",
        mask["maskHeight"]
    );
    assert!(
        close(&mask["scale"], 1.98),
        "freeform/text consumers keep the authored scale"
    );
}

#[test]
fn mask_recipe_clamps_tiny_extents_and_ignores_nonpositive_scale() {
    let output = build_scene_frame(&request(
        main_scene(json!([
            scaled_mask_clip("clamped", 0.1, 0.001, 0.001),
            scaled_mask_clip("fallback", 0.0, 0.5, 0.5),
        ])),
        json!({}),
    ))
    .expect("degenerate mask frame builds");
    let transform = first_layer(&frame_json(&output))["transform"].clone();
    let quad_width = transform["width"].as_f64().expect("quad width");
    let quad_height = transform["height"].as_f64().expect("quad height");
    let recipes: Vec<Value> = output
        .textures
        .iter()
        .filter(|texture| texture.kind == "mask-shape")
        .filter_map(|texture| texture.recipe.clone())
        .collect();
    assert_eq!(recipes.len(), 2);
    let clamped = recipes
        .iter()
        .find(|recipe| recipe["scale"].as_f64() == Some(0.1))
        .expect("scaled recipe");
    assert!(
        close(&clamped["maskWidth"], 0.01 * quad_width),
        "MIN_MASK_DIMENSION floor"
    );
    assert!(
        close(&clamped["maskHeight"], 0.01 * quad_height),
        "MIN_MASK_DIMENSION floor"
    );
    let fallback = recipes
        .iter()
        .find(|recipe| recipe["scale"].as_f64() == Some(1.0))
        .expect("non-positive scale falls back to 1");
    assert!(close(&fallback["maskWidth"], 0.5 * quad_width));
    assert!(close(&fallback["maskHeight"], 0.5 * quad_height));
}

#[test]
fn builtin_parameterized_transitions_evaluate_defaults_overrides_and_host_precedence() {
    let make_scene = |transition_type: &str, params: Value| {
        json!({
            "id": "scene",
            "tracks": {
                "main": {
                    "id": "main",
                    "type": "video",
                    "elements": [
                        {
                            "id": "a", "type": "video", "mediaId": "clip",
                            "startTime": 0, "duration": 120000, "trimStart": 0, "trimEnd": 0,
                            "params": {}
                        },
                        {
                            "id": "b", "type": "video", "mediaId": "clip",
                            "startTime": 120000, "duration": 120000, "trimStart": 0, "trimEnd": 0,
                            "params": {}
                        }
                    ],
                    "transitions": [{
                        "id": "tr1",
                        "type": transition_type,
                        "enabled": true,
                        "duration": 60000,
                        "elementAId": "a",
                        "elementBId": "b",
                        "params": params
                    }]
                },
                "overlay": [],
                "audio": []
            }
        })
    };
    let transition_at = |payload: Value, contributions: Value| -> Value {
        let mut req = request(payload, contributions);
        req.time = 100000;
        let output = build_scene_frame(&req).expect("transition frame builds");
        let frame = frame_json(&output);
        frame["items"]
            .as_array()
            .expect("items")
            .iter()
            .find(|item| item["type"] == "transition")
            .cloned()
            .expect("transition item present")
    };

    let defaults = transition_at(
        make_scene("transition-directional-wipe", json!({})),
        json!({}),
    );
    assert_eq!(defaults["shader"], json!("transition-directional-wipe"));
    assert_eq!(defaults["uniforms"]["directionX"], json!(1.0));
    assert_eq!(defaults["uniforms"]["directionY"], json!(-1.0));
    assert_eq!(defaults["uniforms"]["smoothness"], json!(0.5));

    let bounce_defaults = transition_at(make_scene("transition-bounce", json!({})), json!({}));
    assert_eq!(bounce_defaults["shader"], json!("transition-bounce"));
    assert_eq!(bounce_defaults["uniforms"]["bounces"], json!(3.0));
    assert_eq!(bounce_defaults["uniforms"]["shadow_colourX"], json!(4.0));
    let shadow_height = bounce_defaults["uniforms"]["shadow_height"]
        .as_f64()
        .expect("numeric shadow_height");
    assert!(
        (shadow_height - 0.075).abs() < 1e-6,
        "shadow_height={shadow_height}"
    );

    let overridden = transition_at(
        make_scene(
            "transition-directional-wipe",
            json!({ "directionX": -1.0, "smoothness": 0.25 }),
        ),
        json!({}),
    );
    assert_eq!(overridden["uniforms"]["directionX"], json!(-1.0));
    assert_eq!(overridden["uniforms"]["directionY"], json!(-1.0));
    assert_eq!(overridden["uniforms"]["smoothness"], json!(0.25));

    let host_override = transition_at(
        make_scene("transition-directional-wipe", json!({ "smoothness": 0.25 })),
        json!({
            "transition:main/tr1": {
                "shader": "custom-wipe",
                "uniforms": { "smoothness": 0.9 }
            }
        }),
    );
    assert_eq!(host_override["shader"], json!("custom-wipe"));
    let host_smoothness = host_override["uniforms"]["smoothness"]
        .as_f64()
        .expect("numeric smoothness");
    assert!(
        (host_smoothness - 0.9).abs() < 1e-6,
        "host_smoothness={host_smoothness}"
    );
    assert!(host_override["uniforms"].get("directionX").is_none());
}
