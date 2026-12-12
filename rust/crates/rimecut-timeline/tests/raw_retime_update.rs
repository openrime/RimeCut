use rimecut_timeline::{
    apply_raw_retime_update, compile_raw_retime, normalize_raw_retime, TimelineError,
};
use serde_json::{json, Value};

fn media(kind: &str) -> Value {
    json!({
        "id":"clip", "type":kind, "startTime":700, "duration":120,
        "trimStart":20, "trimEnd":10, "sourceDuration":150,
        "name":"source", "muted":false, "hidden":true,
        "params":{"volume":0.75,"future":{"enabled":false}},
        "sourceFlags":{"proxy":true,"opaque":[null,3,"keep"]},
        "extension":{"gauge":{"min":-7,"max":19},"nested":[{"x":false}]}
    })
}

fn keys<'a>(element: &'a Value, path: &str) -> &'a [Value] {
    element["animations"][path]["keys"].as_array().unwrap()
}

fn close(actual: f64, expected: f64) {
    assert!((actual - expected).abs() < 1e-6, "{actual} != {expected}");
}

fn assert_atomic_error(original: &Value, retime: Option<&Value>) {
    let snapshot = original.clone();
    match apply_raw_retime_update(original, retime, "failure") {
        Err(TimelineError::InvalidTimes { element_id, reason }) => {
            assert_eq!(element_id, "clip");
            assert!(!reason.is_empty());
        }
        other => panic!("expected structured InvalidTimes failure, got {other:?}"),
    }
    assert_eq!(
        original, &snapshot,
        "failed updates must not mutate the input"
    );
}

#[test]
fn normalization_preserves_raw_config_point_and_signed_handle_extensions() {
    let raw = json!({"mode":"curve","maintainPitch":false,"configExtra":{"x":[1,false]},"points":[
        {"id":"later","sourceTime":140,"rate":8,"pointExtra":"tail"},
        {"id":"hidden","sourceTime":-20,"rate":0.001,"segmentToNext":"bezier","tangentMode":"broken",
         "leftHandle":{"dt":-3,"dv":0.25,"handleExtra":{"keep":true}},
         "rightHandle":{"dt":7,"dv":-0.1,"handleExtra":[2,3]},"pointExtra":{"keep":null}}
    ]});
    let mut expected = raw.clone();
    expected["points"] = json!([raw["points"][1], raw["points"][0]]);
    expected["points"][0]["rate"] = json!(0.01);
    expected["points"][1]["rate"] = json!(5.0);
    assert_eq!(normalize_raw_retime(Some(&raw)).unwrap(), Some(expected));
    for (rate, expected_rate) in [(-2.0, 1.0), (0.0, 1.0), (8.0, 5.0), (0.001, 0.01)] {
        let raw = json!({"rate":rate,"maintainPitch":false,"extra":{"a":1}});
        let mut expected = raw.clone();
        expected["rate"] = json!(expected_rate);
        assert_eq!(normalize_raw_retime(Some(&raw)).unwrap(), Some(expected));
    }
    assert_eq!(normalize_raw_retime(None).unwrap(), None);
    assert_eq!(normalize_raw_retime(Some(&Value::Null)).unwrap(), None);
    assert_eq!(
        normalize_raw_retime(Some(
            &json!({"mode":"curve","points":[],"extra":true,"maintainPitch":false})
        ))
        .unwrap(),
        Some(json!({"rate":1.0,"extra":true,"maintainPitch":false}))
    );
}

#[test]
fn equal_source_collisions_are_stable_last_wins_before_surviving_id_validation() {
    let raw = json!({"mode":"curve","points":[
        {"id":"same","sourceTime":0,"rate":1},
        {"id":"same","sourceTime":10,"rate":2},
        {"id":"replacement","sourceTime":0,"rate":3,"winner":true}
    ]});
    let normalized = normalize_raw_retime(Some(&raw)).unwrap().unwrap();
    assert_eq!(
        normalized["points"],
        json!([
            {"id":"replacement","sourceTime":0,"rate":3.0,"winner":true},
            {"id":"same","sourceTime":10,"rate":2.0}
        ])
    );
    let duplicate = json!({"mode":"curve","points":[
        {"id":"same","sourceTime":0,"rate":1},
        {"id":"same","sourceTime":10,"rate":2}
    ]});
    assert!(matches!(
        normalize_raw_retime(Some(&duplicate)),
        Err(TimelineError::InvalidTimes { .. })
    ));
}

#[test]
fn default_curve_is_linear_and_extends_the_first_point_before_its_source_origin() {
    let curve = json!({"mode":"curve","points":[
        {"id":"first","sourceTime":20,"rate":1.0},
        {"id":"last","sourceTime":140,"rate":2.0}
    ]});
    let compiled = compile_raw_retime(Some(&curve)).unwrap();
    // Integral of 1 / (1 + source_offset / 120), not a timeline-linear ramp.
    close(
        compiled.duration_for_source_span(120.0, 20.0, 1.0),
        120.0 * 2.0_f64.ln(),
    );
    close(compiled.source_to_clip(10.0, -10.0, 1.0), 10.0);
    close(compiled.clip_to_source(10.0, -10.0, 1.0), 10.0);
    close(compiled.effective_rate_at_clip(0.0, -10.0, 1.0), 1.0);
    let next = apply_raw_retime_update(&media("video"), Some(&curve), "default").unwrap();
    assert_eq!(next["duration"], 83);
    assert_eq!(
        next["retime"], curve,
        "computation defaults must not rewrite stored points"
    );
}

#[test]
fn hidden_points_are_retained_and_absolute_source_times_respect_nonzero_trims() {
    let curve = json!({"mode":"curve","extra":"full-span","points":[
        {"id":"hidden-before","sourceTime":-100,"rate":4.0,"segmentToNext":"step"},
        {"id":"before-trim","sourceTime":0,"rate":1.0,"segmentToNext":"step"},
        {"id":"visible","sourceTime":50,"rate":2.0,"segmentToNext":"step"},
        {"id":"hidden-after","sourceTime":200,"rate":4.0,"segmentToNext":"step"}
    ]});
    let compiled = compile_raw_retime(Some(&curve)).unwrap();
    close(compiled.source_to_clip(120.0, 20.0, 1.0), 75.0);
    close(compiled.clip_to_source(75.0, 20.0, 1.0), 120.0);
    let next = apply_raw_retime_update(&media("video"), Some(&curve), "origin").unwrap();
    assert_eq!(next["duration"], 75); // [20,50] at 1x + [50,140] at 2x.
    assert_eq!(next["retime"], curve);
    assert_eq!(next["trimStart"], 20);
    assert_eq!(next["trimEnd"], 10);
}

#[test]
fn video_and_audio_constant_updates_preserve_every_unowned_raw_field() {
    for kind in ["video", "audio"] {
        for (rate, duration) in [(2.0, 60), (0.5, 240)] {
            let original = media(kind);
            let snapshot = original.clone();
            let retime = json!({"rate":rate,"maintainPitch":false,"extension":{"owner":"source"}});
            let next = apply_raw_retime_update(&original, Some(&retime), "constant").unwrap();
            let mut expected = original.clone();
            expected["duration"] = json!(duration);
            expected["retime"] = retime;
            assert_eq!(next, expected);
            assert_eq!(original, snapshot);
            assert!(next.get("animations").is_none());
            assert!(next.get("movements").is_none());
        }
    }
}

#[test]
fn missing_source_duration_recovers_fractional_old_span_and_rounds_only_final_duration() {
    let original = json!({"id":"clip","type":"audio","startTime":7,"duration":3,
        "trimStart":2,"trimEnd":4,"retime":{"rate":0.5},"opaque":{"keep":true}});
    // Old source span is 1.5, recovered source duration 7.5, and 1x rounds to 2.
    let next = apply_raw_retime_update(&original, None, "fallback").unwrap();
    assert_eq!(
        next,
        json!({"id":"clip","type":"audio","startTime":7,"duration":2,
        "trimStart":2,"trimEnd":4,"opaque":{"keep":true}})
    );
    let slower =
        apply_raw_retime_update(&original, Some(&json!({"rate":0.5})), "fallback").unwrap();
    assert_eq!(slower["duration"], 3);
    assert!(slower.get("sourceDuration").is_none());
}

#[test]
fn pitch_false_is_owned_and_clearing_removes_only_retime_while_rederiving_duration() {
    let mut original = media("audio");
    original["duration"] = json!(999);
    original["retime"] = json!({"rate":2,"maintainPitch":true});
    let next = apply_raw_retime_update(
        &original,
        Some(&json!({"rate":2,"maintainPitch":false})),
        "pitch",
    )
    .unwrap();
    assert_eq!(next["duration"], 60);
    assert_eq!(next["retime"]["maintainPitch"], false);
    for clear in [None, Some(&Value::Null)] {
        let cleared = apply_raw_retime_update(&next, clear, "clear").unwrap();
        let mut expected = original.clone();
        expected["duration"] = json!(120);
        expected.as_object_mut().unwrap().remove("retime");
        assert_eq!(cleared, expected);
    }
}

#[test]
fn nonretimable_capabilities_reject_without_mutating_the_raw_element() {
    for kind in ["image", "text", "shape", "sticker", "adjustment"] {
        let original = media(kind);
        assert_atomic_error(&original, Some(&json!({"rate":2})));
        assert_atomic_error(&original, None);
    }
}

#[test]
fn zero_visible_source_span_removes_duration_dependent_animation_and_movement() {
    let mut original = media("video");
    original["sourceDuration"] = json!(10);
    original["animations"] =
        json!({"opacity":{"keys":[{"id":"a","time":0,"value":1,"segmentToNext":"linear"}]}});
    original["movements"] = json!([movement()]);
    let next = apply_raw_retime_update(&original, Some(&json!({"rate":2})), "zero").unwrap();
    let mut expected = original.clone();
    expected["duration"] = json!(0);
    expected["retime"] = json!({"rate":2.0});
    expected.as_object_mut().unwrap().remove("animations");
    expected.as_object_mut().unwrap().remove("movements");
    assert_eq!(next, expected);
}

#[test]
fn unsafe_math_and_malformed_owned_fields_return_structured_atomic_failures() {
    let original = media("video");
    for (field, value) in [
        ("startTime", json!(-1)),
        ("duration", json!(1.5)),
        ("trimStart", json!(9_007_199_254_740_992_i64)),
        ("trimEnd", Value::Null),
        ("sourceDuration", json!(1e308)),
    ] {
        let mut bad = original.clone();
        bad[field] = value;
        assert_atomic_error(&bad, Some(&json!({"rate":2})));
    }
    let mut overflow = original.clone();
    overflow["sourceDuration"] = json!(9_007_199_254_740_991_i64);
    assert_atomic_error(&overflow, Some(&json!({"rate":0.01})));
    overflow.as_object_mut().unwrap().remove("sourceDuration");
    overflow["duration"] = json!(9_007_199_254_740_991_i64);
    overflow["retime"] = json!({"rate":5});
    assert_atomic_error(&overflow, None);
    // JSON cannot encode NaN/Infinity; null and nonnumeric fields must not become defaults.
    for bad_retime in [
        json!({"rate":null}),
        json!({"maintainPitch":"false"}),
        json!({"mode":"future","rate":2}),
        json!({"mode":"curve","points":[{"id":"p","sourceTime":0,"rate":2,"rightHandle":{"dt":1,"dv":null}}]}),
        json!({"mode":"curve","points":[{"id":"p","sourceTime":0,"rate":2,"leftHandle":{"dt":-3.5,"dv":0}}]}),
    ] {
        assert_atomic_error(&original, Some(&bad_retime));
    }
    let mut bad_animation = original.clone();
    bad_animation["animations"] =
        json!({"opacity":{"keys":[{"id":"bad","time":0,"value":null,"segmentToNext":"linear"}]}});
    assert_atomic_error(&bad_animation, Some(&json!({"rate":2})));
    // Owned key containers must be validated before duration-zero removal too;
    // opaque extensions remain valid and must not hide a malformed leaf/component.
    for source_duration in [150, 10] {
        for malformed_keys in [json!({"not":"an array"}), Value::Null, json!("bad")] {
            for composite in [false, true] {
                let mut bad = original.clone();
                bad["sourceDuration"] = json!(source_duration);
                let malformed = json!({"keys":malformed_keys,"extra":{"keep":[false,null]}});
                bad["animations"] = if composite {
                    json!({"fill":{"r":malformed,
                        "g":{"keys":[{"id":"valid","time":0,"value":1,"segmentToNext":"linear"}],
                             "extra":{"channel":"valid"}},
                        "extra":{"colorSpace":"opaque"}}})
                } else {
                    json!({"opacity":malformed})
                };
                assert_atomic_error(&bad, Some(&json!({"rate":2})));
            }
        }
    }
    let mut bad_movement = original.clone();
    bad_movement["movements"] = json!({"not":"an array"});
    assert_atomic_error(&bad_movement, Some(&json!({"rate":2})));
}

#[test]
fn shortened_duration_slices_linear_discrete_rgba_and_unknown_recognizable_channels() {
    let mut original = media("video");
    let scalar = json!({"extra":{"channel":true},"extrapolation":"hold","keys":[
        {"id":"a","time":0,"value":0,"segmentToNext":"linear","tangentMode":"flat","extra":{"key":true}},
        {"id":"b","time":120,"value":12,"segmentToNext":"linear","tangentMode":"flat"}
    ]});
    original["animations"] = json!({
        "opacity":scalar,"future.scalar":scalar,
        "future.discrete":{"extra":{"discrete":true},"keys":[
            {"id":"late","time":90,"value":"held-before-first","extra":7},
            {"id":"later","time":110,"value":"next"}]},
        "fill":{"r":scalar,"g":scalar,"b":scalar,"a":scalar,"extra":{"colorSpace":"future"}}
    });
    let next = apply_raw_retime_update(&original, Some(&json!({"rate":2})), "slice").unwrap();
    for path in ["opacity", "future.scalar"] {
        let channel = &next["animations"][path];
        assert_eq!(channel["extra"], scalar["extra"]);
        assert_eq!(channel["extrapolation"], "hold");
        assert_eq!(channel["keys"][0], scalar["keys"][0]);
        assert_eq!(channel["keys"].as_array().unwrap().len(), 2);
        assert_eq!(channel["keys"][1]["time"], 60);
        close(channel["keys"][1]["value"].as_f64().unwrap(), 6.0);
    }
    assert_eq!(
        next["animations"]["future.discrete"]["extra"],
        json!({"discrete":true})
    );
    assert_eq!(keys(&next, "future.discrete").len(), 1);
    assert_eq!(keys(&next, "future.discrete")[0]["time"], 60);
    assert_eq!(
        keys(&next, "future.discrete")[0]["value"],
        "held-before-first"
    );
    assert_eq!(
        next["animations"]["fill"]["extra"],
        json!({"colorSpace":"future"})
    );
    for component in ["r", "g", "b", "a"] {
        let channel = &next["animations"]["fill"][component];
        assert_eq!(channel["extra"], scalar["extra"]);
        assert_eq!(channel["keys"][0], scalar["keys"][0]);
        assert_eq!(channel["keys"][1]["time"], 60);
        close(channel["keys"][1]["value"].as_f64().unwrap(), 6.0);
    }
    assert_eq!(
        next,
        apply_raw_retime_update(&original, Some(&json!({"rate":2})), "slice").unwrap()
    );
}

#[test]
fn bezier_left_slice_keeps_unique_start_id_and_analytic_curve_continuity() {
    let mut original = media("video");
    original["animations"] = json!({"opacity":{"extra":"bezier","keys":[
        {"id":"a","time":0,"value":0,"segmentToNext":"bezier","tangentMode":"broken",
         "rightHandle":{"dt":40,"dv":0,"extra":"handle"},"extra":"start"},
        {"id":"b","time":120,"value":120,"segmentToNext":"linear","tangentMode":"broken",
         "leftHandle":{"dt":-40,"dv":0}}
    ]}});
    let next = apply_raw_retime_update(&original, Some(&json!({"rate":2})), "bezier").unwrap();
    let sliced = keys(&next, "opacity");
    // The shared TS-compatible sampler bisects for 20 iterations. Its parameter
    // error is bounded by 2^-20; this curve's maximum value derivative is 180,
    // so 1e-3 bounds value-space subdivision error without relaxing tick checks.
    let curve_close = |actual: f64, expected: f64| {
        assert!((actual - expected).abs() < 1e-3, "{actual} != {expected}");
    };
    // Intentional legacy TS bug fix: replace the segment start rather than append
    // another copy of its stable ID when subdividing the left Bézier segment.
    assert_eq!(sliced.len(), 2);
    assert_eq!(sliced.iter().filter(|key| key["id"] == "a").count(), 1);
    assert_eq!(sliced[0]["extra"], "start");
    assert_eq!(sliced[0]["rightHandle"]["extra"], "handle");
    close(sliced[0]["rightHandle"]["dt"].as_f64().unwrap(), 20.0);
    close(sliced[0]["rightHandle"]["dv"].as_f64().unwrap(), 0.0);
    assert_eq!(sliced[1]["time"], 60);
    curve_close(sliced[1]["value"].as_f64().unwrap(), 60.0);
    close(sliced[1]["leftHandle"]["dt"].as_f64().unwrap(), -20.0);
    curve_close(sliced[1]["leftHandle"]["dv"].as_f64().unwrap(), -30.0);
    // Independent Bernstein midpoint of returned controls: x=30, y=18.75.
    // Original x(u)=120u, y(u)=120(3u²-2u³), so y(30)=18.75.
    let x_mid = (3.0 * sliced[0]["rightHandle"]["dt"].as_f64().unwrap()
        + 3.0 * (60.0 + sliced[1]["leftHandle"]["dt"].as_f64().unwrap())
        + 60.0)
        / 8.0;
    let y_mid = (3.0 * sliced[0]["rightHandle"]["dv"].as_f64().unwrap()
        + 3.0 * (60.0 + sliced[1]["leftHandle"]["dv"].as_f64().unwrap())
        + 60.0)
        / 8.0;
    close(x_mid, 30.0);
    curve_close(y_mid, 18.75);
}

#[test]
fn duration_growth_preserves_interior_scalar_curve_but_adds_discrete_held_boundary() {
    let mut original = media("audio");
    original["animations"] = json!({
        "opacity":{"extra":"scalar","keys":[
            {"id":"a","time":0,"value":0,"segmentToNext":"bezier","tangentMode":"broken","rightHandle":{"dt":40,"dv":0,"extra":1}},
            {"id":"b","time":120,"value":120,"segmentToNext":"linear","tangentMode":"broken","leftHandle":{"dt":-40,"dv":0}}]},
        "future.switch":{"extra":"discrete","keys":[{"id":"d","time":20,"value":false,"extra":"key"}]}
    });
    let next = apply_raw_retime_update(&original, Some(&json!({"rate":0.5})), "grow").unwrap();
    assert_eq!(next["duration"], 240);
    assert_eq!(
        next["animations"]["opacity"],
        original["animations"]["opacity"]
    );
    let discrete = keys(&next, "future.switch");
    assert_eq!(discrete.len(), 2);
    assert_eq!(
        discrete[0],
        original["animations"]["future.switch"]["keys"][0]
    );
    assert_eq!(discrete[1]["time"], 240);
    assert_eq!(discrete[1]["value"], false);
    assert_eq!(next["animations"]["future.switch"]["extra"], "discrete");
}

fn movement() -> Value {
    json!({"id":"move","presetId":"custom","label":"camera","startTime":20,"duration":80,
        "curveStart":0.25,"curveEnd":0.75,"transitionEasing":[0.42,0,0.58,1],
        "channels":{"transform.position.x":[
            {"time":0,"value":0,"extra":{"key":true}},
            {"time":1,"value":80,"easing":[0,0,1,1],"extra":"tail"}]},
        "params":{"mode":"hold"},"extra":{"range":[false,null,7]}})
}

#[test]
fn only_video_movements_are_left_clipped_with_lossless_windows_holds_and_seeded_ids() {
    let mut original = media("video");
    let range = movement();
    original["movements"] = json!([range]);
    let next = apply_raw_retime_update(&original, Some(&json!({"rate":2})), "seed").unwrap();
    let mut held = range.clone();
    held["id"] = json!("move::split:4:seed:prepare-leading-missing:9:movements");
    held["startTime"] = json!(0);
    held["duration"] = json!(20);
    held["curveEnd"] = json!(0.25);
    held["channels"] = json!({"transform.position.x":[{"time":0,"value":20.0}]});
    let mut clipped = range.clone();
    clipped["id"] = json!("move::split:4:seed:left:9:movements");
    clipped["duration"] = json!(40);
    clipped["curveEnd"] = json!(0.5);
    assert_eq!(next["movements"], json!([held, clipped]));
    assert_eq!(
        next,
        apply_raw_retime_update(&original, Some(&json!({"rate":2})), "seed").unwrap()
    );
    let another_seed =
        apply_raw_retime_update(&original, Some(&json!({"rate":2})), "other").unwrap();
    assert_ne!(
        next["movements"][1]["id"],
        another_seed["movements"][1]["id"]
    );
    let grown = apply_raw_retime_update(&original, Some(&json!({"rate":0.5})), "seed").unwrap();
    assert_eq!(grown["movements"], original["movements"]);
    original["type"] = json!("audio");
    original["movements"] =
        json!({"opaque":"audio metadata, not a movement capability","extra":[1,false]});
    let audio = apply_raw_retime_update(&original, Some(&json!({"rate":2})), "seed").unwrap();
    assert_eq!(audio["movements"], original["movements"]);
}
