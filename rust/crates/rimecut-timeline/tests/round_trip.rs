//! Golden round-trip + semantic tests for the typed `TScene` schema.
//!
//! The fixture (`packages/api/__tests__/fixtures/timeline-scene.golden.json`)
//! is authored in the exact JSON shape `apps/web` serialises through the
//! headless project adapter. It is shared with the TypeScript parity suite;
//! canonical-JSON comparison (recursively sorted keys, RFC 8785 subset —
//! same algorithm as `rimecut-headless`'s `canonical_json`) keeps the
//! comparison byte-stable across serde field-order differences.

use rimecut_timeline::edit::{
    add_element, add_track, move_element, new_scene, remove_element, set_param, trim_element,
};
use rimecut_timeline::resolve::{element_is_active, resolve_active_elements, scene_duration};
use rimecut_timeline::schema::{
    Bookmark, TScene, TextElement, TextTrack, TimelineElement, TimelineTrack,
};

const GOLDEN: &str =
    include_str!("../../../../packages/api/__tests__/fixtures/timeline-scene.golden.json");

/// RFC 8785-subset canonicalisation identical to
/// `rimecut_headless::canonical_json::canonical_json_string`.
fn canonical(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(canonical).collect())
        }
        serde_json::Value::Object(source) => {
            let mut keys: Vec<&String> = source.keys().collect();
            keys.sort();
            let mut target = serde_json::Map::new();
            for key in keys {
                target.insert(key.clone(), canonical(&source[key]));
            }
            serde_json::Value::Object(target)
        }
        other => other.clone(),
    }
}

fn golden_scene() -> TScene {
    let document: serde_json::Value = serde_json::from_str(GOLDEN)
        .unwrap_or_else(|error| panic!("golden fixture must parse: {error}"));
    let scene = document
        .get("scene")
        .expect("golden fixture carries a `scene` object");
    serde_json::from_value(scene.clone())
        .unwrap_or_else(|error| panic!("golden scene must deserialize: {error}"))
}

#[test]
fn golden_round_trips_losslessly() {
    let scene = golden_scene();
    let serialised = serde_json::to_value(&scene).expect("TScene must serialise");
    let original: serde_json::Value = serde_json::from_str(GOLDEN).expect("fixture parses");
    let original = original.get("scene").expect("scene present").clone();

    assert_eq!(
        canonical(&serialised),
        canonical(&original),
        "serialised scene must equal the golden payload under canonical JSON"
    );
}

#[test]
fn curve_retime_preserves_speed_points_and_unknown_fields() -> Result<(), Box<dyn std::error::Error>>
{
    let mut original: serde_json::Value = serde_json::from_str(GOLDEN)?;
    let retime = serde_json::json!({
        "mode": "curve",
        "maintainPitch": true,
        "points": [
            { "id": "speed-a", "sourceTime": 0, "rate": 1, "segmentToNext": "linear", "tangentMode": "auto" },
            { "id": "speed-b", "sourceTime": 240000, "rate": 2, "segmentToNext": "bezier", "tangentMode": "broken", "leftHandle": { "dt": -60000, "dv": -0.25 } }
        ],
        "futureOption": { "enabled": true }
    });
    original["scene"]["tracks"]["main"]["elements"][0]["retime"] = retime.clone();
    let scene: TScene = serde_json::from_value(original["scene"].clone())?;
    let serialized = serde_json::to_value(scene)?;
    assert_eq!(
        canonical(&serialized["tracks"]["main"]["elements"][0]["retime"]),
        canonical(&retime)
    );
    Ok(())
}

#[test]
fn golden_deserialises_every_variant() {
    let scene = golden_scene();
    assert_eq!(scene.id, "scene-golden");
    assert_eq!(scene.tracks.overlay.len(), 3);
    assert_eq!(scene.main_track().elements.len(), 4);
    assert_eq!(scene.tracks.audio.len(), 1);

    // Additive unknown fields preserved verbatim.
    assert!(
        scene.extra.contains_key("templateMeta"),
        "scene-level unknown fields must ride in extra"
    );

    let main = scene.main_track();
    assert_eq!(main.transitions.as_ref().expect("transitions").len(), 1);

    // Every main-track element variant present.
    let tags: Vec<&str> = main.elements.iter().map(|e| e.type_tag()).collect();
    assert_eq!(tags, ["video", "video", "image", "template-clip"]);

    // Audio source sub-union.
    let audio_track = &scene.tracks.audio[0];
    assert_eq!(audio_track.elements().len(), 2);
}

#[test]
fn deserialise_rejects_non_video_main_track() {
    let json = r#"{
        "id": "s", "name": "S", "isMain": true,
        "tracks": {
            "overlay": [],
            "main": { "type": "text", "id": "t", "name": "T", "elements": [] },
            "audio": []
        },
        "bookmarks": [],
        "createdAt": "2026-08-17T00:00:00.000Z",
        "updatedAt": "2026-08-17T00:00:00.000Z"
    }"#;
    let result = serde_json::from_str::<TScene>(json);
    assert!(result.is_err(), "non-video main track must be rejected");
}

#[test]
fn edit_operations_round_trip() {
    let mut scene = new_scene("s1", "Scene", "2026-08-17T00:00:00.000Z", "main", "Main");

    let text = TimelineElement::Text(TextElement {
        base: rimecut_timeline::schema::BaseElement {
            id: "t-1".into(),
            name: "Title".into(),
            duration: 1_200_000,
            start_time: 0,
            trim_start: 0,
            trim_end: 1_200_000,
            source_duration: None,
            animations: None,
            params: [
                ("opacity".to_string(), serde_json::json!(1.0)),
                ("blendMode".to_string(), serde_json::json!("normal")),
            ]
            .into_iter()
            .collect(),
        },
        hidden: Some(false),
        effects: None,
        extra: serde_json::Map::new(),
    });
    let anchor = add_element(&mut scene, "main", text, None).expect("add text");
    assert_eq!(anchor.track_id, "main");
    assert_eq!(anchor.index, 0);

    // Param patch overwrites and deletes on null.
    let mut patch = rimecut_timeline::ElementParamValues::new();
    patch.insert("opacity".into(), serde_json::json!(0.5));
    set_param(&mut scene, "t-1", patch).expect("set param");
    assert_eq!(
        scene.main_track().elements[0].base().params.get("opacity"),
        Some(&serde_json::json!(0.5))
    );

    // Trim keeps invariants.
    trim_element(&mut scene, "t-1", Some(240_000), Some(600_000), None, None).expect("trim");
    let base = scene.main_track().elements[0].base();
    assert_eq!((base.start_time, base.duration), (240_000, 600_000));

    // Moving to a new overlay track.
    add_track(
        &mut scene,
        TimelineTrack::Text(TextTrack {
            id: "overlay-text".into(),
            name: "Overlay".into(),
            elements: vec![],
            hidden: false,
        }),
    )
    .expect("add track");
    move_element(&mut scene, "t-1", "overlay-text", 0).expect("move");
    assert_eq!(scene.main_track().elements.len(), 0);
    assert_eq!(
        scene
            .track("overlay-text")
            .and_then(|t| t.elements().first().map(|e| e.base().id.clone())),
        Some("t-1".into())
    );

    // Removal returns the element for undo records.
    let removed = remove_element(&mut scene, "t-1").expect("remove");
    assert_eq!(removed.base().id, "t-1");

    // Round-trip after mutations.
    let serialised = serde_json::to_value(&scene).expect("serialise");
    let deserialised: TScene = serde_json::from_value(serialised.clone()).expect("deserialise");
    assert_eq!(serde_json::to_value(&deserialised).unwrap(), serialised);
}

#[test]
fn resolve_reports_active_elements_in_render_order() {
    let scene = golden_scene();

    // t=0: main video-1 + text-1 + graphic-1 + effect-1.
    let at_zero = resolve_active_elements(&scene, 0);
    let ids: Vec<&str> = at_zero
        .iter()
        .map(|e| e.element.base().id.as_str())
        .collect();
    assert!(ids.contains(&"video-1"));
    assert!(ids.contains(&"text-1"));
    assert!(ids.contains(&"graphic-1"));
    assert!(ids.contains(&"effect-1"));
    assert!(!ids.contains(&"video-2"), "video-2 starts at 2.16M ticks");

    // Render order: main below, overlays above in track order.
    let text_pos = at_zero
        .iter()
        .position(|e| e.element.base().id == "text-1")
        .expect("text-1 resolved");
    let video_pos = at_zero
        .iter()
        .position(|e| e.element.base().id == "video-1")
        .expect("video-1 resolved");
    assert!(video_pos < text_pos, "main layer renders below overlays");

    // t=2.2M ticks: overlap window [2.16M, 2.4M) between video-1/video-2.
    let at_transition = resolve_active_elements(&scene, 2_200_000);
    let ids: Vec<&str> = at_transition
        .iter()
        .map(|e| e.element.base().id.as_str())
        .collect();
    assert!(ids.contains(&"video-1") && ids.contains(&"video-2"));

    // Element window predicate.
    let video2 = scene
        .main_track()
        .elements
        .iter()
        .find(|e| e.base().id == "video-2")
        .expect("video-2");
    assert!(element_is_active(video2, 2_160_000));
    assert!(!element_is_active(video2, 2_159_999));
    assert!(!element_is_active(video2, 2_160_000 + 2_400_000));

    // Duration: max end = audio VO at 2.4M + 4.56M = 6.96M ticks
    // (template-clip ends 6.72M).
    assert_eq!(scene_duration(&scene), 6_960_000);
}

#[test]
fn bookmarks_round_trip_through_scene_extra() {
    let scene = golden_scene();
    let bookmark: Vec<Bookmark> = scene.bookmarks.clone();
    assert_eq!(bookmark.len(), 2);
    assert_eq!(bookmark[0].note.as_deref(), Some("切入航拍"));
    assert_eq!(bookmark[1].duration, Some(120_000));
}
