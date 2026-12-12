use rimecut_timeline::resolve::resolve_scene_state;
use serde_json::{json, Value};

fn video(movements: Value, params: Value, animations: Value) -> Value {
    json!({
        "id":"clip", "type":"video", "mediaId":"media", "startTime":0,
        "duration":120000,"trimStart":0,"trimEnd":120000,"params":params,
        "animations":animations,"movements":movements
    })
}
fn scene(element: Value) -> Value {
    json!({"id":"scene","tracks":{"main":{"id":"main","type":"video","elements":[element],"transitions":[]},"overlay":[],"audio":[]}})
}
fn movement(channels: Value, params: Value) -> Value {
    json!({"id":"move","presetId":"preset","label":"move","startTime":0,"duration":100,"curveStart":0.0,"curveEnd":1.0,"channels":channels,"params":params})
}

#[test]
fn movement_scalar_overrides_animation_for_transform_and_fov() {
    let element = video(
        json!([movement(
            json!({
                "transform.positionX":[{"time":0.0,"value":0.0},{"time":1.0,"value":100.0}],
                "panorama.fov":[{"time":0.0,"value":60.0},{"time":1.0,"value":120.0}],
                "panorama.horizontalFov":[{"time":0.0,"value":70.0},{"time":1.0,"value":110.0}]
            }),
            json!({})
        )]),
        json!({"transform.positionX":5.0,"panorama.fov":60.0}),
        json!({"transform.positionX":{"keys":[{"time":0,"value":5.0},{"time":100,"value":25.0}]},"panorama.fov":{"keys":[{"time":0,"value":60.0},{"time":100,"value":80.0}]}}),
    );
    let state = resolve_scene_state(&scene(element), 50).expect("resolve state");
    assert_eq!(
        state["video"][0]["params"]["transform.positionX"],
        json!(50.0)
    );
    assert_eq!(state["video"][0]["params"]["panorama.fov"], json!(90.0));
    assert_eq!(
        state["video"][0]["params"]["panorama.horizontalFov"],
        json!(90.0)
    );
}

#[test]
fn movement_discrete_params_override_base_but_absent_channels_keep_animations() {
    let element = video(
        json!([movement(
            json!({"transform.positionY":[{"time":0.0,"value":0.0},{"time":1.0,"value":20.0}]}),
            json!({"panorama.mode":"little-planet"})
        )]),
        json!({"panorama.mode":"erp","transform.positionY":2.0,"transform.positionX":1.0}),
        json!({"transform.positionY":{"keys":[{"time":0,"value":2.0,"segmentToNext":"linear"},{"time":100,"value":12.0}]},"transform.positionX":{"keys":[{"time":0,"value":1.0,"segmentToNext":"linear"},{"time":100,"value":11.0}]}}),
    );
    let state = resolve_scene_state(&scene(element), 50).expect("resolve state");
    assert_eq!(
        state["video"][0]["params"]["panorama.mode"],
        json!("little-planet")
    );
    assert_eq!(
        state["video"][0]["params"]["transform.positionY"],
        json!(10.0)
    );
    assert_eq!(
        state["video"][0]["params"]["transform.positionX"],
        json!(6.0)
    );
}

#[test]
fn movement_uses_element_local_clip_time() {
    let mut element = video(
        json!([movement(
            json!({"transform.positionX":[{"time":0.0,"value":0.0},{"time":1.0,"value":100.0}]}),
            json!({})
        )]),
        json!({"transform.positionX":0.0}),
        json!({}),
    );
    element["startTime"] = json!(100);
    let state = resolve_scene_state(&scene(element), 150).expect("resolve state");
    assert_eq!(state["video"][0]["localTime"], json!(50));
    assert_eq!(
        state["video"][0]["params"]["transform.positionX"],
        json!(50.0)
    );
}
#[test]
fn malformed_movement_data_is_a_scene_resolution_error() {
    let element = video(
        json!([{"id":"bad","startTime":0,"duration":100,"channels":[]}]),
        json!({}),
        json!({}),
    );
    let error = resolve_scene_state(&scene(element), 10).expect_err("malformed movement rejected");
    assert!(error.contains("movement"));
}
