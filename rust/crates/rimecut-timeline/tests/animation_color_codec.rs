use rimecut_timeline::{format_animation_color, parse_animation_color};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ColorCase {
    input: String,
    linear_rgba: [f64; 4],
    formatted: String,
}

#[derive(Deserialize)]
struct Fixture {
    version: u32,
    reference: String,
    cases: Vec<ColorCase>,
}

#[test]
fn json_round_trip_keeps_near_opaque_animation_alpha_below_one() {
    let rgba: [f64; 4] = serde_json::from_str("[1,0,0,0.9999999999999999]")
        .expect("valid finite animation components");
    assert_eq!(rgba[3], 0.9999999999999999);
    assert!(rgba[3] < 1.0);
    assert_eq!(
        format_animation_color(rgba).expect("finite color"),
        "#ff0000ff"
    );
    let encoded = serde_json::to_string(&rgba).expect("serialize components");
    let reopened: [f64; 4] = serde_json::from_str(&encoded).expect("reopen components");
    assert_eq!(reopened, rgba);
}

#[test]
fn canonical_animation_color_matches_existing_culori_f64_oracles() {
    let fixture: Fixture =
        serde_json::from_str(include_str!("fixtures/animation-color-culori.v1.json"))
            .expect("fixed current-Culori reference fixture");
    assert_eq!(fixture.version, 1);
    assert!(fixture.reference.starts_with("culori@4.0.2"));
    assert_eq!(fixture.cases.len(), 84);
    for case in fixture.cases {
        let actual = parse_animation_color(&case.input)
            .unwrap_or_else(|error| panic!("{}: {error}", case.input));
        for (component, (actual, expected)) in actual.iter().zip(case.linear_rgba).enumerate() {
            assert!(
                (actual - expected).abs() <= 1e-10,
                "{} component {component}: {actual} != {expected}",
                case.input
            );
        }
        assert_eq!(
            format_animation_color(actual).expect("finite components"),
            case.formatted,
            "formatted color for {}",
            case.input
        );
        assert_eq!(
            format_animation_color(case.linear_rgba).expect("reference finite components"),
            case.formatted,
            "reference formatting for {}",
            case.input
        );
    }
}

#[test]
fn canonical_animation_color_rejects_invalid_or_nonfinite_input() {
    for value in [
        "",
        "#12",
        "red trailing",
        "rgb(1 2)",
        "rgb(1e999 0 0)",
        "color(unknown 1 0 0)",
        "var(--color)",
        "currentColor",
    ] {
        assert!(
            parse_animation_color(value).is_err(),
            "invalid color accepted: {value}"
        );
    }
    for value in [
        [f64::NAN, 0.0, 0.0, 1.0],
        [0.0, f64::INFINITY, 0.0, 1.0],
        [0.0, 0.0, 0.0, f64::NEG_INFINITY],
    ] {
        assert!(format_animation_color(value).is_err());
    }
}
