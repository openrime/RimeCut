use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};
use std::collections::HashSet;

fn clip() -> Value {
    json!({"id":"clip","type":"video","name":"Shot","mediaId":"media","startTime":10,"duration":100,"trimStart":20,"trimEnd":7,"params":{},"opaque":{"retained":[1,true,"yes"]}})
}

fn document(element: Value) -> Value {
    json!({"scenes":[{"sceneId":"scene","payload":{"scenePayload":{"id":"scene","name":"Scene","isMain":true,"createdAt":"now","updatedAt":"now","opaqueScene":true,"tracks":{"main":{"id":"main","type":"video","elements":[element],"transitions":[{"opaqueTransition":true}]},"overlay":[],"audio":[]}}}}]})
}

fn command(split: i64, right: &str, retain: &str) -> Value {
    json!({"kind":"timeline.split","sceneId":"scene","payload":{"payloadVersion":1,"elementId":"clip","splitAtTime":split,"sourceTrackId":"main","rightElementId":right,"retainSide":retain}})
}

fn apply(document: &Value, command: &Value) -> Value {
    match execute_edit_on_document(document, command) {
        EditExecOutcome::Applied { scene_payload, .. } => scene_payload,
        other => panic!("split rejected: {other:?}"),
    }
}

fn elements(scene: &Value) -> &Vec<Value> {
    scene["tracks"]["main"]["elements"].as_array().unwrap()
}

fn approx(actual: &Value, expected: f64) {
    assert!(
        (actual.as_f64().unwrap() - expected).abs() < 1e-8,
        "{actual} != {expected}"
    );
}

#[test]
fn source_duration_and_nonzero_trim_are_authoritative_for_constant_retime() {
    let mut original = clip();
    original["retime"] =
        json!({"mode":"constant","rate":2,"maintainPitch":true,"unknownRetime":"keep"});
    original["sourceDuration"] = json!(250);
    let scene = apply(&document(original.clone()), &command(50, "right", "both"));
    let halves = elements(&scene);
    assert_eq!(halves.len(), 2);
    assert_eq!(halves[0]["duration"], 40);
    assert_eq!(halves[0]["trimEnd"], 150); // 7 + (250 - 20 - 7) - 80
    assert_eq!(halves[1]["trimStart"], 100);
    assert_eq!(halves[1]["duration"], 60);
    assert_eq!(halves[0]["retime"], original["retime"]);
    assert_eq!(halves[1]["retime"], original["retime"]);
    assert_eq!(
        scene["tracks"]["main"]["transitions"],
        json!([{"opaqueTransition":true}])
    );
}

#[test]
fn legacy_omitted_intent_fields_keep_the_stored_mapping_total_span() {
    let mut original = clip();
    original["startTime"] = json!(0);
    original["duration"] = json!(240_000);
    original["trimStart"] = json!(0);
    original["trimEnd"] = json!(0);
    original["sourceDuration"] = json!(2_400_000);
    let mut expected = document(original.clone())["scenes"][0]["payload"]["scenePayload"].clone();
    let mut expected_left = original.clone();
    expected_left["duration"] = json!(120_000);
    expected_left["trimEnd"] = json!(120_000);
    expected_left["name"] = json!("Shot (left)");
    let mut expected_right = original.clone();
    expected_right["id"] = json!("clip::split-right");
    expected_right["startTime"] = json!(120_000);
    expected_right["duration"] = json!(120_000);
    expected_right["trimStart"] = json!(120_000);
    expected_right["name"] = json!("Shot (right)");
    expected["tracks"]["main"]["elements"] = json!([expected_left, expected_right]);
    let scene = apply(
        &document(original),
        &json!({
            "kind":"timeline.split", "sceneId":"scene",
            "payload":{"elementId":"clip","splitAtTime":120_000}
        }),
    );
    let halves = elements(&scene);
    assert_eq!(halves[0]["trimEnd"], 120_000);
    assert_eq!(halves[1]["trimStart"], 120_000);
    assert_eq!(halves[1]["id"], "clip::split-right");
    assert_eq!(scene, expected);
}

#[test]
fn legacy_commands_copy_historical_tick_movement_and_animation_channels_verbatim() {
    let mut original = clip();
    original["animations"] = json!({"opacity":{"keys":[
        {"id":"historical","time":2_400_000,"value":0.7,"interpolation":"hold","opaque":true}
    ]},"$version":1});
    let mut historical = movement("historical", 0, 100, "pan", 0.0, 90.0);
    historical["channels"]["pan"][1]["time"] = json!(2_400_000);
    original["movements"] = json!([historical]);
    let document = document(original.clone());
    let scene = apply(
        &document,
        &json!({"kind":"timeline.split","sceneId":"scene","payload":{"elementId":"clip","splitAtTime":50}}),
    );
    for half in elements(&scene) {
        assert_eq!(half["animations"], original["animations"]);
        assert_eq!(half["movements"], original["movements"]);
    }
    match execute_edit_on_document(&document, &command(50, "explicit-right", "both")) {
        EditExecOutcome::Rejected(rejection) => {
            assert_eq!(rejection.reason, "payload-invalid");
            assert!(rejection.detail.contains("normalized"));
        }
        other => panic!("invalid explicit normalized movement accepted: {other:?}"),
    }
}

#[test]
fn source_anchored_linear_speed_curve_has_fixed_analytic_split_oracle() {
    let mut original = clip();
    original["duration"] = json!(500);
    original["trimStart"] = json!(200);
    original["trimEnd"] = json!(100);
    original["sourceDuration"] = json!(1200);
    original["retime"] = json!({"mode":"curve","points":[
        {"id":"speed-a","sourceTime":0,"rate":1,"segmentToNext":"linear","tangentMode":"flat"},
        {"id":"speed-b","sourceTime":1000,"rate":2,"segmentToNext":"linear","tangentMode":"flat"}
    ],"opaqueCurve":true});
    let scene = apply(&document(original.clone()), &command(110, "right", "both"));
    let halves = elements(&scene);
    // r(s)=1+s/1000: source span = 1200*(exp(100/1000)-1) = 126.205...
    assert_eq!(halves[0]["trimEnd"], 874);
    assert_eq!(halves[1]["trimStart"], 326);
    assert_eq!(halves[0]["retime"], original["retime"]);
    assert_eq!(halves[1]["retime"], original["retime"]);
}

#[test]
fn retain_modes_and_legacy_default_ids_have_exact_output_identity() {
    for (side, ids) in [
        ("both", vec!["clip", "right"]),
        ("left", vec!["clip"]),
        ("right", vec!["right"]),
    ] {
        let scene = apply(&document(clip()), &command(50, "right", side));
        let actual: Vec<_> = elements(&scene)
            .iter()
            .map(|element| element["id"].as_str().unwrap())
            .collect();
        assert_eq!(actual, ids);
        for half in elements(&scene) {
            let is_left = half["id"] == "clip";
            assert_eq!(
                half["name"],
                if is_left {
                    "Shot (left)"
                } else {
                    "Shot (right)"
                }
            );
            assert_eq!(half["opaque"], clip()["opaque"]);
        }
    }
    let scene = apply(
        &document(clip()),
        &json!({"kind":"timeline.split","sceneId":"scene","payload":{"elementId":"clip","splitAtTime":50}}),
    );
    assert_eq!(elements(&scene)[1]["id"], "clip::split-right");
}

#[test]
fn scene_wide_collisions_and_invalid_guards_reject_without_mutation() {
    let mut original = document(clip());
    original["scenes"][0]["payload"]["scenePayload"]["tracks"]["overlay"] =
        json!([{"id":"overlay","type":"graphic","elements":[{"id":"taken","type":"gauge"}]}]);
    let snapshot = original.clone();
    for side in ["both", "left", "right"] {
        assert!(matches!(
            execute_edit_on_document(&original, &command(50, "taken", side)),
            EditExecOutcome::Rejected(_)
        ));
    }
    for value in [json!(null), json!(""), json!(12)] {
        let mut invalid = command(50, "right", "both");
        invalid["payload"]["rightElementId"] = value;
        assert!(matches!(
            execute_edit_on_document(&original, &invalid),
            EditExecOutcome::Rejected(_)
        ));
    }
    for field in ["retainSide", "sourceTrackId"] {
        let mut invalid = command(50, "right", "both");
        invalid["payload"][field] = json!("invalid");
        assert!(matches!(
            execute_edit_on_document(&original, &invalid),
            EditExecOutcome::Rejected(_)
        ));
    }
    for time in [10, 110] {
        assert!(matches!(
            execute_edit_on_document(&original, &command(time, "right", "both")),
            EditExecOutcome::Rejected(_)
        ));
    }
    let batch = json!({"kind":"timeline.batch","sceneId":"scene","payload":{"payloadVersion":1,"operations":[
        {"kind":"timeline.split","payload":command(50,"fresh","both")["payload"].clone()},
        {"kind":"timeline.split","payload":command(30,"taken","both")["payload"].clone()}
    ]}});
    assert!(matches!(
        execute_edit_on_document(&original, &batch),
        EditExecOutcome::Rejected(_)
    ));
    assert_eq!(original, snapshot);
}

fn scalar_keys(segment: &str) -> Value {
    json!({"keys":[
        {"id":"a","time":0,"value":0,"segmentToNext":segment,"tangentMode":"broken","rightHandle":{"dt":20,"dv":0},"opaqueKey":true},
        {"id":"b","time":100,"value":1,"segmentToNext":"linear","tangentMode":"flat","leftHandle":{"dt":-20,"dv":0}}
    ],"extrapolation":{"before":"linear","after":"hold"},"opaqueChannel":true})
}

#[test]
fn scalar_linear_step_and_bezier_boundaries_preserve_values_handles_and_metadata() {
    for segment in ["linear", "step", "bezier"] {
        let mut original = clip();
        original["animations"] = json!({"opacity":scalar_keys(segment)});
        let scene = apply(&document(original), &command(60, "right", "both"));
        let halves = elements(&scene);
        let left = &halves[0]["animations"]["opacity"];
        let right = &halves[1]["animations"]["opacity"];
        let expected = if segment == "step" { 0.0 } else { 0.5 };
        approx(&left["keys"][1]["value"], expected);
        approx(&right["keys"][0]["value"], expected);
        assert_eq!(left["keys"].as_array().unwrap().len(), 2);
        assert_eq!(right["keys"].as_array().unwrap().len(), 2);
        assert_eq!(left["keys"][0]["opaqueKey"], true);
        assert_eq!(left["opaqueChannel"], true);
        assert_eq!(
            left["extrapolation"],
            json!({"before":"linear","after":"hold"})
        );
        assert_eq!(right["extrapolation"], left["extrapolation"]);
        assert_eq!(right["keys"][0]["segmentToNext"], segment);
        if segment == "bezier" {
            // At t=.5: q=(10,50,90), r=(30,70), cut=50. Boundary
            // handles therefore have dt=-20/+20, not the linear thirds.
            approx(&left["keys"][0]["rightHandle"]["dt"], 10.0);
            approx(&left["keys"][1]["leftHandle"]["dt"], -20.0);
            approx(&left["keys"][1]["leftHandle"]["dv"], -0.25);
            approx(&right["keys"][0]["rightHandle"]["dt"], 20.0);
            approx(&right["keys"][0]["rightHandle"]["dv"], 0.25);
            approx(&right["keys"][1]["leftHandle"]["dt"], -10.0);
        }
        for channel in [left, right] {
            let ids: HashSet<_> = channel["keys"]
                .as_array()
                .unwrap()
                .iter()
                .map(|key| key["id"].as_str().unwrap())
                .collect();
            assert_eq!(ids.len(), channel["keys"].as_array().unwrap().len());
        }
    }
}

#[test]
fn native_bare_keyframe_arrays_keep_legacy_hold_interpolation_and_shape() {
    let mut original = clip();
    original["animations"] = json!({"opacity":[
        {"id":"array-a","time":0,"value":0.2,"interpolation":"hold","opaqueKey":true},
        {"id":"array-b","time":100,"value":0.8,"interpolation":"linear"}
    ]});
    let scene = apply(&document(original), &command(60, "right", "both"));
    let halves = elements(&scene);
    let left = &halves[0]["animations"]["opacity"];
    let right = &halves[1]["animations"]["opacity"];
    assert!(left.is_array() && right.is_array());
    assert_eq!(left[0]["opaqueKey"], true);
    approx(&left[1]["value"], 0.2);
    approx(&right[0]["value"], 0.2);
    assert_eq!(right[0]["interpolation"], "hold");
    assert_eq!(right[1]["time"], 50);
}

#[test]
fn discrete_components_nested_paths_and_extrapolated_boundaries_are_sliced() {
    let mut original = clip();
    original["animations"] = json!({
        "$version":{"number":3,"keys":["opaque annotation, not a channel"]},
        "params.color":{"r":scalar_keys("linear"),"g":{"keys":[{"id":"g","time":0,"value":0.8,"segmentToNext":"linear","tangentMode":"flat"}]}},
        "effects.fx.params.mode":{"keys":[{"id":"mode-a","time":0,"value":"normal"},{"id":"mode-b","time":80,"value":"multiply"}]},
        "nested":{"opacity":{"keys":[{"id":"late-a","time":60,"value":0.6,"segmentToNext":"linear","tangentMode":"flat"},{"id":"late-b","time":80,"value":0.8,"segmentToNext":"linear","tangentMode":"flat"}],"extrapolation":{"before":"linear","after":"linear"}}}
    });
    let scene = apply(&document(original), &command(50, "right", "both"));
    let halves = elements(&scene);
    approx(
        &halves[0]["animations"]["params.color"]["r"]["keys"][1]["value"],
        0.4,
    );
    approx(
        &halves[1]["animations"]["params.color"]["g"]["keys"][0]["value"],
        0.8,
    );
    assert_eq!(
        halves[1]["animations"]["effects.fx.params.mode"]["keys"][0]["value"],
        "normal"
    );
    assert_eq!(
        halves[1]["animations"]["effects.fx.params.mode"]["keys"][1]["time"],
        40
    );
    approx(
        &halves[0]["animations"]["nested"]["opacity"]["keys"][0]["value"],
        0.0,
    );
    approx(
        &halves[0]["animations"]["nested"]["opacity"]["keys"][1]["value"],
        0.4,
    );
    approx(
        &halves[1]["animations"]["nested"]["opacity"]["keys"][0]["value"],
        0.4,
    );
    for half in halves {
        assert_eq!(
            half["animations"]["$version"],
            json!({"number":3,"keys":["opaque annotation, not a channel"]})
        );
    }
}

fn movement(id: &str, start: i64, duration: i64, path: &str, from: f64, to: f64) -> Value {
    let mut range = json!({"id":id,"presetId":"preset","label":"Range","startTime":start,"duration":duration,"curveStart":0,"curveEnd":1,"channels":{},"params":{},"opaqueRange":{"kept":true}});
    range["channels"][path] = json!([{"time":0,"value":from},{"time":1,"value":to}]);
    range
}

// Independent two-key evaluator for these fixed fixtures. No engine mapping is
// used to calculate the expected cut or transition values.
fn movement_value(ranges: &Value, path: &str, local: f64) -> f64 {
    let mut terminal = None;
    for range in ranges.as_array().unwrap() {
        let Some(keys) = range["channels"][path].as_array() else {
            continue;
        };
        let start = range["startTime"].as_f64().unwrap();
        let duration = range["duration"].as_f64().unwrap();
        let progress = ((local - start) / duration).clamp(0.0, 1.0);
        let u = range["curveStart"].as_f64().unwrap()
            + progress
                * (range["curveEnd"].as_f64().unwrap() - range["curveStart"].as_f64().unwrap());
        let mut value = keys[0]["value"].as_f64().unwrap();
        if keys.len() == 2 {
            let mut mix = (u - keys[0]["time"].as_f64().unwrap())
                / (keys[1]["time"].as_f64().unwrap() - keys[0]["time"].as_f64().unwrap());
            if let Some(easing) = keys[0]["easing"].as_array() {
                let cubic = |t: f64, a: f64, b: f64| {
                    3.0 * (1.0 - t) * (1.0 - t) * t * a + 3.0 * (1.0 - t) * t * t * b + t * t * t
                };
                let (mut low, mut high) = (0.0, 1.0);
                for _ in 0..50 {
                    let mid = (low + high) / 2.0;
                    if cubic(
                        mid,
                        easing[0].as_f64().unwrap(),
                        easing[2].as_f64().unwrap(),
                    ) < mix
                    {
                        low = mid;
                    } else {
                        high = mid;
                    }
                }
                mix = cubic(
                    (low + high) / 2.0,
                    easing[1].as_f64().unwrap(),
                    easing[3].as_f64().unwrap(),
                );
            }
            value += mix * (keys[1]["value"].as_f64().unwrap() - value);
        }
        terminal = Some(value);
        if local < start + duration {
            return value;
        }
    }
    terminal.unwrap()
}

#[test]
fn future_only_channels_and_params_are_held_across_both_halves() {
    let mut original = clip();
    original["duration"] = json!(500);
    let mut pan = movement("pan", 0, 100, "pan", 0.0, 100.0);
    pan["params"] = json!({"mode":"pan"});
    let mut tilt = movement("tilt", 300, 100, "tilt", 40.0, 80.0);
    tilt["params"] = json!({"mode":"tilt","futureOnly":true});
    tilt["opaqueRange"] = json!({"keep":"yes"});
    original["movements"] = json!([pan, tilt]);
    let scene = apply(&document(original), &command(200, "future-right", "both"));
    let halves = elements(&scene);
    for time in [0.0, 50.0, 100.0, 199.0] {
        assert_eq!(movement_value(&halves[0]["movements"], "tilt", time), 40.0);
    }
    for time in [0.0, 50.0, 100.0] {
        assert_eq!(movement_value(&halves[1]["movements"], "tilt", time), 40.0);
    }
    assert_eq!(
        halves[1]["movements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|range| range["channels"].get("tilt").is_some())
            .unwrap()["opaqueRange"],
        json!({"keep":"yes"})
    );
    assert_eq!(
        halves[1]["movements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|range| range["params"].get("futureOnly").is_some())
            .unwrap()["params"]["futureOnly"],
        true
    );
}

#[test]
fn movement_cut_preserves_curve_windows_and_completed_per_channel_holds() {
    let mut original = clip();
    original["duration"] = json!(1000);
    let mut pan = movement("pan", 0, 100, "panorama.pan", 0.0, 720.0);
    pan["params"] = json!({"panorama.mode":"little-planet"});
    original["movements"] = json!([pan, movement("tilt", 200, 200, "panorama.tilt", 0.0, 80.0)]);
    let scene = apply(&document(original), &command(310, "right", "both"));
    let halves = elements(&scene);
    let left = halves[0]["movements"].as_array().unwrap();
    let right = halves[1]["movements"].as_array().unwrap();
    let left_pan = left
        .iter()
        .find(|range| range["channels"].get("panorama.pan").is_some())
        .unwrap();
    assert_eq!(left_pan["duration"], 100);
    assert_eq!(left_pan["curveEnd"], 1);
    let right_pan = right
        .iter()
        .find(|range| range["channels"].get("panorama.pan").is_some())
        .unwrap();
    assert_eq!(right_pan["startTime"], 0);
    assert_eq!(right_pan["channels"]["panorama.pan"][0]["value"], 720.0);
    let right_tilt = right
        .iter()
        .find(|range| range["channels"].get("panorama.tilt").is_some())
        .unwrap();
    assert_eq!(right_tilt["curveStart"], 0.5);
    assert_eq!(right_tilt["duration"], 100);
    assert_eq!(right_tilt["channels"]["panorama.tilt"][0]["value"], 0.0);
    assert_eq!(right_tilt["channels"]["panorama.tilt"][1]["value"], 80.0);
    assert_eq!(right[0]["params"]["panorama.mode"], "little-planet");
    assert_eq!(
        movement_value(&halves[0]["movements"], "panorama.pan", 300.0),
        720.0
    );
    assert_eq!(
        movement_value(&halves[1]["movements"], "panorama.pan", 0.0),
        720.0
    );
    assert_eq!(
        movement_value(&halves[1]["movements"], "panorama.tilt", 0.0),
        40.0
    );
    assert_eq!(
        movement_value(&halves[1]["movements"], "panorama.tilt", 100.0),
        80.0
    );
    let active = halves[1]["movements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|range| range["channels"].get("panorama.tilt").is_some())
        .unwrap();
    approx(&active["curveStart"], 0.5);
    assert_eq!(active["duration"], 100);
    assert_eq!(active["opaqueRange"], json!({"kept":true}));
}

#[test]
fn movement_gap_split_preserves_transition_curve_and_terminal_hold() {
    let mut original = clip();
    original["duration"] = json!(500);
    original["movements"] = json!([
        movement("first", 0, 100, "pan", 0.0, 20.0),
        movement("second", 300, 100, "pan", 80.0, 100.0)
    ]);
    let scene = apply(&document(original.clone()), &command(210, "right", "both"));
    let right = &elements(&scene)[1]["movements"];
    assert!((movement_value(right, "pan", 0.0) - 50.0).abs() < 1e-8);
    assert!((movement_value(right, "pan", 50.0) - 72.2503).abs() < 0.01);
    let scene = apply(&document(original), &command(460, "held", "right"));
    let held = &elements(&scene)[0]["movements"];
    assert_eq!(movement_value(held, "pan", 0.0), 100.0);
}

#[test]
fn opaque_gauge_and_sticker_payloads_are_not_typed_or_reencoded() {
    for kind in ["gauge", "sticker"] {
        let mut original = clip();
        original["type"] = json!(kind);
        original["retime"] = json!({"opaqueNonRetimable":true});
        original["sourceDuration"] = json!(999);
        original["effects"] = json!([{"id":"fx","params":{"opaque":[1,2]},"untyped":true}]);
        original["masks"] = json!([{"id":"mask","shape":{"unknown":true}}]);
        let scene = apply(&document(original.clone()), &command(50, "right", "both"));
        for half in elements(&scene) {
            for field in ["opaque", "effects", "masks", "retime", "sourceDuration"] {
                assert_eq!(half[field], original[field]);
            }
        }
        assert_eq!(elements(&scene)[0]["trimEnd"], 67);
        assert_eq!(elements(&scene)[1]["trimStart"], 60);
    }
}

#[test]
fn repeated_left_splits_have_deterministic_unique_boundary_ids() {
    let mut original = clip();
    original["animations"] = json!({"opacity":scalar_keys("bezier")});
    let original = document(original);
    let first_command = command(70, "right-one", "both");
    let first = apply(&original, &first_command);
    assert_eq!(first, apply(&original, &first_command));
    let mut next_document = original;
    next_document["scenes"][0]["payload"]["scenePayload"] = first;
    let second = apply(&next_document, &command(40, "right-two", "both"));
    assert_eq!(elements(&second).len(), 3);
    let mut all_new = HashSet::new();
    for element in elements(&second) {
        let keys = element["animations"]["opacity"]["keys"].as_array().unwrap();
        let ids: HashSet<_> = keys.iter().map(|key| key["id"].as_str().unwrap()).collect();
        assert_eq!(ids.len(), keys.len());
        for id in ids.into_iter().filter(|id| !matches!(*id, "a" | "b")) {
            assert!(
                all_new.insert(id),
                "generated id repeated across splits: {id}"
            );
        }
    }
}

#[test]
fn malformed_supported_animation_and_movement_data_reject_atomically() {
    for (field, invalid) in [
        (
            "animations",
            json!({"opacity":{"keys":[{"id":"x","time":0,"value":0,"segmentToNext":"unsupported"}]}}),
        ),
        (
            "animations",
            json!({"opacity":{"keys":[{"id":"x","time":0,"value":0},{"id":"x","time":1,"value":1}]}}),
        ),
        (
            "movements",
            json!([{"id":"bad","startTime":0,"duration":0,"curveStart":0,"curveEnd":1,"channels":{},"params":{}}]),
        ),
    ] {
        let mut original = clip();
        original[field] = invalid;
        let document = document(original);
        assert!(matches!(
            execute_edit_on_document(&document, &command(50, "right", "both")),
            EditExecOutcome::Rejected(_)
        ));
    }
}

#[test]
fn legacy_unnamed_clip_retains_empty_display_name_default() {
    let mut original = clip();
    original.as_object_mut().unwrap().remove("name");
    let scene = apply(
        &document(original),
        &json!({"kind":"timeline.split","sceneId":"scene","payload":{"elementId":"clip","splitAtTime":50}}),
    );
    assert_eq!(elements(&scene)[0]["name"], " (left)");
    assert_eq!(elements(&scene)[1]["name"], " (right)");
}
