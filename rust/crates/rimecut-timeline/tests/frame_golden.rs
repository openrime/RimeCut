//! Golden FrameDescriptor parity anchor (docs/rimecut-cli-for-agent.md §4 D7).
//!
//! The same `frame-descriptor.golden.json` is loaded by the TypeScript
//! suite (`apps/web/src/lib/headless/frame-descriptor.golden.test.ts`),
//! which runs the product web chain (`evaluateWorkerFrame` →
//! `buildScene` → `resolveRenderTreeAsync` → `buildFrameDescriptor`).
//! This suite runs the Rust SDK chain (`resolve_active_elements` →
//! `build_frame_descriptor`) over the identical scene. Drift between
//! the two evaluation paths fails one of the suites — that is the
//! point.
//!
//! Only the semantics both sides own are pinned: layer order, track
//! sorting, hidden filtering, contain-fit transform math, positionScale,
//! negative-scale flips, opacity, blend mapping, clear colour, and frame
//! time. `textureId` strings are host plumbing (web: node-tree paths;
//! Rust: `media:<id>` placeholders) and are resolved back to element ids
//! here only to address the expected rows.

use std::collections::HashMap;

use compositor::FrameItemDescriptor;
use rimecut_timeline::build_frame_descriptor;
use rimecut_timeline::frame::CanvasGeometry;
use rimecut_timeline::{resolve_active_elements, MediaTime, TScene, TimelineElement};

const FIXTURE: &str = "../../../packages/api/__tests__/fixtures/frame-descriptor.golden.json";

fn fixture() -> serde_json::Value {
    let manifest = env!("CARGO_MANIFEST_DIR");
    let path = std::path::Path::new(manifest).join(FIXTURE);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read golden fixture {}: {error}", path.display()));
    serde_json::from_str(&text).expect("golden fixture must parse")
}

fn golden_scene(fixture: &serde_json::Value) -> TScene {
    serde_json::from_value(fixture["scene"].clone())
        .expect("golden scene must deserialize into the typed schema")
}

/// mediaId → elementId across every visual track, so layer items can be
/// addressed by element id regardless of the host's texture-id scheme.
fn media_id_index(scene: &TScene) -> HashMap<String, String> {
    let mut index = HashMap::new();
    let mut visit = |element: &TimelineElement| {
        let (media_id, element_id) = match element {
            TimelineElement::Video(video) => (video.media_id.clone(), video.base.id.clone()),
            TimelineElement::Image(image) => (image.media_id.clone(), image.base.id.clone()),
            _ => return,
        };
        index.insert(media_id, element_id);
    };
    for element in &scene.main_track().elements {
        visit(element);
    }
    for track in &scene.tracks.overlay {
        for element in track.elements() {
            visit(element);
        }
    }
    index
}

fn media_dims(fixture: &serde_json::Value) -> HashMap<String, (u32, u32)> {
    fixture["mediaAssets"]
        .as_array()
        .expect("mediaAssets array")
        .iter()
        .map(|entry| {
            (
                entry["id"].as_str().expect("id").to_string(),
                (
                    entry["width"].as_u64().expect("width") as u32,
                    entry["height"].as_u64().expect("height") as u32,
                ),
            )
        })
        .collect()
}

fn assert_close(actual: f32, expected: f64, context: &str) {
    assert!(
        (actual as f64 - expected).abs() < 1e-3,
        "{context}: expected {expected}, got {actual}"
    );
}

#[test]
fn golden_frame_descriptor_matches_expected_layers() {
    let fixture = fixture();
    let scene = golden_scene(&fixture);
    let canvas = &fixture["canvas"];
    let geometry = CanvasGeometry {
        width: canvas["width"].as_u64().expect("canvas width") as u32,
        height: canvas["height"].as_u64().expect("canvas height") as u32,
    };
    let tick: MediaTime = fixture["tick"].as_i64().expect("tick") as MediaTime;
    let position_scale = fixture["positionScale"].as_f64().expect("positionScale");

    let resolved = resolve_active_elements(&scene, tick);
    let frame = build_frame_descriptor(
        geometry,
        &resolved,
        tick,
        &media_dims(&fixture),
        position_scale,
    )
    .expect("build golden frame descriptor");

    // Frame-level contract.
    assert_eq!(frame.width, geometry.width);
    assert_eq!(frame.height, geometry.height);
    assert_eq!(frame.clear.color, [0.0, 0.0, 0.0, 1.0]);
    let expected_time = fixture["expectedTime"].as_f64().expect("expectedTime") as f32;
    assert!(
        (frame.time - expected_time).abs() < 1e-3,
        "time: expected {expected_time}, got {}",
        frame.time
    );

    let media_index = media_id_index(&scene);
    let expected: Vec<serde_json::Value> = fixture["expectedLayers"]
        .as_array()
        .expect("expectedLayers array")
        .clone();

    let mut matched = 0;
    for (item, want) in frame.items.iter().zip(expected.iter()) {
        let layer = match item {
            FrameItemDescriptor::Layer(layer) => layer,
            _ => continue,
        };
        matched += 1;
        // Address by element id via the media-id index.
        let media_id = layer
            .texture_id
            .strip_prefix("media:")
            .expect("golden fixture only pins media-backed layers");
        let element_id = media_index
            .get(media_id)
            .unwrap_or_else(|| panic!("unknown media id {media_id}"));
        assert_eq!(
            element_id,
            want["elementId"].as_str().expect("elementId"),
            "layer {matched} order mismatch"
        );

        let transform = &want["transform"];
        assert_close(
            layer.transform.center_x,
            transform["centerX"].as_f64().expect("centerX"),
            "centerX",
        );
        assert_close(
            layer.transform.center_y,
            transform["centerY"].as_f64().expect("centerY"),
            "centerY",
        );
        assert_close(
            layer.transform.width,
            transform["width"].as_f64().expect("width"),
            "width",
        );
        assert_close(
            layer.transform.height,
            transform["height"].as_f64().expect("height"),
            "height",
        );
        assert_close(
            layer.transform.rotation_degrees,
            transform["rotationDegrees"]
                .as_f64()
                .expect("rotationDegrees"),
            "rotationDegrees",
        );
        assert_eq!(
            layer.transform.flip_x,
            transform["flipX"].as_bool().expect("flipX"),
            "flipX"
        );
        assert_eq!(
            layer.transform.flip_y,
            transform["flipY"].as_bool().expect("flipY"),
            "flipY"
        );
        assert_close(
            layer.opacity,
            want["opacity"].as_f64().expect("opacity"),
            "opacity",
        );
        assert_eq!(
            serde_json::to_value(&layer.blend_mode).expect("blend serialises"),
            serde_json::Value::String(want["blendMode"].as_str().expect("blendMode").to_string()),
            "blendMode"
        );
    }
    assert_eq!(
        matched,
        expected.len(),
        "expected exactly {} pinned layers",
        expected.len()
    );
}

#[test]
fn golden_fixture_scene_round_trips_through_typed_schema() {
    let scene = golden_scene(&fixture());
    let serialised = serde_json::to_value(&scene).expect("serialise");
    let reparsed: TScene = serde_json::from_value(serialised.clone()).expect("re-parse");
    assert_eq!(scene, reparsed);
    // The hidden element must survive the round-trip (filtered at resolve,
    // not dropped by the codec).
    assert!(serialised.to_string().contains("img-hidden"));
}
