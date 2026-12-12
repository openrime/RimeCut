//! ripple_delete primitive (Task 3.5) — the pure function the
//! protocol executor dispatches to. Close policy ripples later
//! elements back by the deleted span; Leave keeps positions.

use rimecut_timeline::{ripple_delete, RippleGapPolicy};

fn scene_with_clips() -> rimecut_timeline::TScene {
    // main: [a @0 d100] [b @100 d100] [c @200 d100]
    let mut scene =
        rimecut_timeline::new_scene("s1", "Scene", "1970-01-01T00:00:00.000Z", "main", "Main");
    for (id, start) in [("a", 0), ("b", 100), ("c", 200)] {
        let element = serde_json::from_value(serde_json::json!({
            "type": "video",
            "id": id,
            "name": id,
            "startTime": start,
            "duration": 100,
            "trimStart": 0,
            "trimEnd": 0,
            "params": {},
            "mediaId": "m1",
            "sourceDuration": 1000,
        }))
        .expect("element");
        rimecut_timeline::add_element(&mut scene, "main", element, None).expect("add");
    }
    scene
}

fn starts(scene: &rimecut_timeline::TScene) -> Vec<(&'static str, i64)> {
    scene
        .main_track()
        .elements
        .iter()
        .map(|element| {
            let base = element.base();
            // Leak-free: ids are 'a'/'b'/'c' statics in this test.
            match base.id.as_str() {
                "a" => ("a", base.start_time),
                "b" => ("b", base.start_time),
                _ => ("c", base.start_time),
            }
        })
        .collect()
}

#[test]
fn close_ripples_later_elements_back() {
    let mut scene = scene_with_clips();
    ripple_delete(&mut scene, "a", RippleGapPolicy::Close).expect("ripple");
    assert_eq!(
        starts(&scene),
        vec![("b", 0), ("c", 100)],
        "later elements shift back by the deleted span"
    );
}

#[test]
fn leave_keeps_positions() {
    let mut scene = scene_with_clips();
    ripple_delete(&mut scene, "b", RippleGapPolicy::Leave).expect("ripple");
    assert_eq!(
        starts(&scene),
        vec![("a", 0), ("c", 200)],
        "c keeps its position with the gap left open"
    );
}

#[test]
fn deleting_the_last_element_ripples_nothing() {
    let mut scene = scene_with_clips();
    ripple_delete(&mut scene, "c", RippleGapPolicy::Close).expect("ripple");
    assert_eq!(starts(&scene), vec![("a", 0), ("b", 100)]);
}

#[test]
fn middle_delete_closes_the_hole() {
    let mut scene = scene_with_clips();
    ripple_delete(&mut scene, "b", RippleGapPolicy::Close).expect("ripple");
    assert_eq!(
        starts(&scene),
        vec![("a", 0), ("c", 100)],
        "only elements after the deleted span shift"
    );
}

#[test]
fn missing_element_rejects() {
    let mut scene = scene_with_clips();
    assert!(ripple_delete(&mut scene, "nope", RippleGapPolicy::Close).is_err());
    assert_eq!(starts(&scene).len(), 3, "scene unchanged on rejection");
}
