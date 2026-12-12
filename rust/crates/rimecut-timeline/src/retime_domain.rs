//! Lossless raw retime dependency helpers, not a whole-element edit command.
//! Compiled math views never replace stored config, point, or handle metadata.

use std::collections::HashSet;

use serde_json::{json, Value};

use crate::TimelineError;

const MAX_SAFE_TICK: f64 = 9_007_199_254_740_991.0;

fn invalid(reason: impl Into<String>) -> TimelineError {
    TimelineError::InvalidTimes {
        element_id: String::new(),
        reason: reason.into(),
    }
}

fn finite(value: &Value, field: &str) -> Result<f64, TimelineError> {
    value
        .as_f64()
        .filter(|number| number.is_finite())
        .ok_or_else(|| invalid(format!("{field} must be a finite number")))
}

fn safe_tick(value: &Value, field: &str, signed: bool) -> Result<f64, TimelineError> {
    let number = finite(value, field)?;
    if number.fract() != 0.0 || number.abs() > MAX_SAFE_TICK || (!signed && number < 0.0) {
        return Err(invalid(format!(
            "{field} must be a {}safe integer",
            if signed { "" } else { "non-negative " }
        )));
    }
    Ok(number)
}

fn normalized_rate(rate: f64) -> f64 {
    if rate <= 0.0 {
        1.0
    } else {
        rate.clamp(time::MIN_RETIME_RATE, time::MAX_RETIME_RATE)
    }
}

/// Normalize only owned retime fields, retaining all opaque raw extensions.
/// Missing codec enums use the native linear/auto defaults only at compile time.
pub fn normalize_raw_retime(value: Option<&Value>) -> Result<Option<Value>, TimelineError> {
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let raw = value
        .as_object()
        .ok_or_else(|| invalid("retime must be an object"))?;
    if let Some(pitch) = raw.get("maintainPitch") {
        if !pitch.is_boolean() {
            return Err(invalid("retime maintainPitch must be a boolean"));
        }
    }
    let curve = match raw.get("mode") {
        None => {
            if raw.contains_key("points") {
                return Err(invalid("retime points require explicit curve mode"));
            }
            false
        }
        Some(Value::String(mode)) if mode == "constant" => false,
        Some(Value::String(mode)) if mode == "curve" => true,
        Some(_) => return Err(invalid("retime mode must be curve or constant")),
    };
    let mut normalized = raw.clone();
    if !curve {
        let rate = match raw.get("rate") {
            None => 1.0,
            Some(rate) => normalized_rate(finite(rate, "retime rate")?),
        };
        normalized.insert("rate".into(), json!(rate));
        return Ok(Some(Value::Object(normalized)));
    }
    let points = raw
        .get("points")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("retime curve points must be an array"))?;
    if points.is_empty() {
        normalized.remove("mode");
        normalized.remove("points");
        normalized.insert("rate".into(), json!(1.0));
        return Ok(Some(Value::Object(normalized)));
    }
    let mut sorted = Vec::with_capacity(points.len());
    for point in points {
        let point = point
            .as_object()
            .ok_or_else(|| invalid("retime point must be an object"))?;
        let id = point
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| invalid("retime point id must be a non-empty string"))?;
        let source_time = safe_tick(
            point.get("sourceTime").unwrap_or(&Value::Null),
            "retime sourceTime",
            true,
        )?;
        let rate = normalized_rate(finite(
            point.get("rate").unwrap_or(&Value::Null),
            "retime point rate",
        )?);
        for (field, allowed) in [
            ("segmentToNext", &["step", "linear", "bezier"][..]),
            ("tangentMode", &["auto", "aligned", "broken", "flat"][..]),
        ] {
            if let Some(value) = point.get(field) {
                if !value.as_str().is_some_and(|value| allowed.contains(&value)) {
                    return Err(invalid(format!("invalid retime {field}")));
                }
            }
        }
        for field in ["leftHandle", "rightHandle"] {
            if let Some(handle) = point.get(field) {
                if !handle.is_object() {
                    return Err(invalid(format!("retime {field} must be an object")));
                }
                let dt = safe_tick(&handle["dt"], "retime handle dt", true)?;
                if (field == "leftHandle" && dt > 0.0) || (field == "rightHandle" && dt < 0.0) {
                    return Err(invalid(format!(
                        "retime {field} dt has the wrong direction"
                    )));
                }
                finite(&handle["dv"], "retime handle dv")?;
            }
        }
        let mut output = point.clone();
        output.insert("rate".into(), json!(rate));
        sorted.push((source_time, id, Value::Object(output)));
    }
    // Stable ordering makes the final input point at each absolute source time win.
    sorted.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut survivors: Vec<(f64, &str, Value)> = Vec::with_capacity(sorted.len());
    for point in sorted {
        if survivors.last().is_some_and(|last| last.0 == point.0) {
            if let Some(last) = survivors.last_mut() {
                *last = point;
            }
        } else {
            survivors.push(point);
        }
    }
    let mut ids = HashSet::with_capacity(survivors.len());
    for (_, id, _) in &survivors {
        if !ids.insert(*id) {
            return Err(invalid(format!("duplicate retime point id {id}")));
        }
    }
    normalized.insert(
        "points".into(),
        Value::Array(survivors.into_iter().map(|(_, _, point)| point).collect()),
    );
    Ok(Some(Value::Object(normalized)))
}

fn compile_normalized(value: Option<&Value>) -> Result<time::CompiledRetime, TimelineError> {
    let Some(value) = value else {
        return Ok(time::CompiledRetime::constant(1.0));
    };
    if value.get("mode").and_then(Value::as_str) == Some("curve") {
        // Decoding is a computation view, never the source of the returned document.
        let points = serde_json::from_value(value["points"].clone())
            .map_err(|error| invalid(format!("invalid retime points: {error}")))?;
        time::CompiledRetime::curve(points).map_err(invalid)
    } else {
        Ok(time::CompiledRetime::constant(finite(
            &value["rate"],
            "retime rate",
        )?))
    }
}

/// Compile normalized native math without narrowing the stored raw document.
pub fn compile_raw_retime(value: Option<&Value>) -> Result<time::CompiledRetime, TimelineError> {
    let normalized = normalize_raw_retime(value)?;
    compile_normalized(normalized.as_ref())
}

/// Return an independent raw draft for a retime-only dependency update.
/// This does not own session history, ripple, related scenes, or export duration.
pub fn apply_raw_retime_update(
    original: &Value,
    retime: Option<&Value>,
    operation_id: &str,
) -> Result<Value, TimelineError> {
    let apply = || -> Result<Value, TimelineError> {
        let raw = original
            .as_object()
            .ok_or_else(|| invalid("retime element must be an object"))?;
        let video = match raw.get("type").and_then(Value::as_str) {
            Some("video") => true,
            Some("audio") => false,
            _ => return Err(invalid("retime updates require a video or audio element")),
        };
        let start = safe_tick(&original["startTime"], "startTime", false)?;
        let old_duration = safe_tick(&original["duration"], "duration", false)?;
        if old_duration > MAX_SAFE_TICK - start {
            return Err(invalid("original element end exceeds the safe tick range"));
        }
        let trim_start = safe_tick(&original["trimStart"], "trimStart", false)?;
        let trim_end = safe_tick(&original["trimEnd"], "trimEnd", false)?;
        let old_mapping = compile_raw_retime(raw.get("retime"))?;
        let source_duration = match raw.get("sourceDuration") {
            Some(value) => finite(value, "sourceDuration")?,
            None => {
                trim_start + old_mapping.clip_to_source(old_duration, trim_start, 1.0) + trim_end
            }
        };
        if !source_duration.is_finite() || !(0.0..=MAX_SAFE_TICK).contains(&source_duration) {
            return Err(invalid(
                "sourceDuration exceeds the non-negative safe time range",
            ));
        }
        let normalized = normalize_raw_retime(retime)?;
        let mapping = compile_normalized(normalized.as_ref())?;
        let span = (source_duration - trim_start - trim_end).max(0.0);
        let duration = mapping.duration_for_source_span(span, trim_start, 1.0);
        // For non-negative values Rust round and JS Math.round have identical ties.
        if !duration.is_finite() || duration < 0.0 || duration.round() > MAX_SAFE_TICK {
            return Err(invalid(
                "derived duration exceeds the non-negative safe tick range",
            ));
        }
        let duration = duration.round() as i64;
        if duration as f64 > MAX_SAFE_TICK - start {
            return Err(invalid("derived element end exceeds the safe tick range"));
        }
        let mut draft = raw.clone();
        draft.insert("duration".into(), json!(duration));
        match normalized {
            Some(value) => {
                draft.insert("retime".into(), value);
            }
            None => {
                draft.remove("retime");
            }
        }
        // The old enforce pipeline clamps animations even when duration grows or
        // stays unchanged; absent owned fields must not be materialized.
        if let Some(animations) = raw.get("animations") {
            match crate::animation_domain::clamp_raw_animations(animations, duration, operation_id)
                .map_err(invalid)?
            {
                Some(value) => {
                    draft.insert("animations".into(), value);
                }
                None => {
                    draft.remove("animations");
                }
            }
        }
        if video {
            if let Some(movements) = raw.get("movements") {
                // Validate even unchanged movements; only shortening clips them.
                let clipped =
                    crate::movement_domain::clip_raw_movements(movements, duration, operation_id)
                        .map_err(invalid)?;
                if (duration as f64) < old_duration {
                    match clipped {
                        Some(value) => {
                            draft.insert("movements".into(), value);
                        }
                        None => {
                            draft.remove("movements");
                        }
                    }
                }
            }
        }
        Ok(Value::Object(draft))
    };
    apply().map_err(|error| match error {
        TimelineError::InvalidTimes { reason, .. } => TimelineError::InvalidTimes {
            element_id: original
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .into(),
            reason,
        },
        other => other,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn element() -> Value {
        json!({"id":"v", "type":"video", "startTime":30, "duration":100,
            "trimStart":20, "trimEnd":10, "sourceDuration":130,
            "params":{"opaque":[1,2]}, "extension":{"keep":true}})
    }

    #[test]
    fn constants_rederive_duration_without_touching_source_fields() {
        let original = element();
        for (rate, duration) in [(2.0, 50), (0.5, 200)] {
            let next =
                apply_raw_retime_update(&original, Some(&json!({"rate":rate})), "op").unwrap();
            assert_eq!(next["duration"], duration);
            for field in [
                "startTime",
                "trimStart",
                "trimEnd",
                "sourceDuration",
                "params",
                "extension",
            ] {
                assert_eq!(next[field], original[field]);
            }
        }
    }

    #[test]
    fn linear_curve_uses_absolute_source_origin_and_analytic_integral() {
        // r(s)=1+s/100, so integral from 20 to 120 is 100*ln(2.2/1.2).
        let curve = json!({"mode":"curve", "points":[
            {"id":"a", "sourceTime":0, "rate":1},
            {"id":"b", "sourceTime":200, "rate":3}]});
        let mapping = compile_raw_retime(Some(&curve)).unwrap();
        let expected = 100.0 * (2.2_f64 / 1.2).ln();
        assert!((mapping.duration_for_source_span(100.0, 20.0, 1.0) - expected).abs() < 1e-8);
        assert!((mapping.clip_to_source(expected, 20.0, 1.0) - 100.0).abs() < 1e-7);
        let next = apply_raw_retime_update(&element(), Some(&curve), "op").unwrap();
        assert_eq!(next["duration"], 61);
    }

    #[test]
    fn fallback_is_fractional_and_does_not_materialize_source_duration() {
        let original = json!({"id":"a", "type":"audio", "startTime":0,
            "duration":3,"trimStart":2,"trimEnd":4,"retime":{"rate":0.5}});
        let next = apply_raw_retime_update(&original, None, "op").unwrap();
        assert_eq!(next["duration"], 2); // round(3 * .5), not an early source-span snap.
        assert!(next.get("sourceDuration").is_none());
        assert!(next.get("retime").is_none());
        assert!(next.get("animations").is_none());
        assert_eq!(next["trimStart"], 2);
        assert_eq!(next["trimEnd"], 4);
    }

    #[test]
    fn raw_metadata_hidden_points_and_pitch_false_survive_normalization() {
        let raw = json!({"mode":"curve", "maintainPitch":false,"future":{"codec":7},"points":[
            {"id":"end","sourceTime":200,"rate":9,"extra":"end"},
            {"id":"hidden","sourceTime":-100,"rate":0.001,"segmentToNext":"bezier",
                "leftHandle":{"dt":-2,"dv":0.1,"opaque":[4]},"pointExtra":true}]});
        let next = normalize_raw_retime(Some(&raw)).unwrap().unwrap();
        assert_eq!(next["maintainPitch"], false);
        assert_eq!(next["future"], raw["future"]);
        assert_eq!(next["points"][0]["sourceTime"], -100);
        assert_eq!(next["points"][0]["rate"], 0.01);
        assert_eq!(
            next["points"][0]["leftHandle"],
            raw["points"][1]["leftHandle"]
        );
        assert_eq!(next["points"][0]["pointExtra"], true);
        assert_eq!(next["points"][1]["rate"], 5.0);
        assert!(next["points"][1].get("tangentMode").is_none());
        compile_raw_retime(Some(&next)).unwrap();
    }

    #[test]
    fn equal_time_last_wins_before_surviving_duplicate_id_validation() {
        let raw = json!({"mode":"curve", "points":[
            {"id":"same","sourceTime":1,"rate":1},
            {"id":"same","sourceTime":2,"rate":2},
            {"id":"replacement","sourceTime":2,"rate":3}]});
        let next = normalize_raw_retime(Some(&raw)).unwrap().unwrap();
        assert_eq!(next["points"].as_array().unwrap().len(), 2);
        assert_eq!(next["points"][1]["id"], "replacement");
        compile_raw_retime(Some(&raw)).unwrap();
        let duplicate = json!({"mode":"curve","points":[
            {"id":"same","sourceTime":1,"rate":1},
            {"id":"same","sourceTime":2,"rate":2}]});
        assert!(normalize_raw_retime(Some(&duplicate)).is_err());
    }

    #[test]
    fn defaults_empty_curve_and_clear_preserve_opaque_config() {
        for rate in [0.0, -1.0] {
            let next =
                normalize_raw_retime(Some(&json!({"rate":rate,"maintainPitch":false,"x":7})))
                    .unwrap()
                    .unwrap();
            assert_eq!(next["rate"], 1.0);
            assert_eq!(next["maintainPitch"], false);
            assert_eq!(next["x"], 7);
        }
        let empty = normalize_raw_retime(Some(
            &json!({"mode":"curve","points":[],"x":7,"maintainPitch":false}),
        ))
        .unwrap()
        .unwrap();
        assert_eq!(empty, json!({"rate":1.0,"x":7,"maintainPitch":false}));
        assert!(normalize_raw_retime(None).unwrap().is_none());
        assert!(normalize_raw_retime(Some(&Value::Null)).unwrap().is_none());
        let mut original = element();
        original["retime"] = json!({"rate":2,"maintainPitch":true});
        let next = apply_raw_retime_update(
            &original,
            Some(&json!({"rate":2,"maintainPitch":false})),
            "op",
        )
        .unwrap();
        assert_eq!(next["duration"], 50);
        assert_eq!(next["retime"]["maintainPitch"], false);
    }

    #[test]
    fn dependency_clipping_is_deterministic_and_growth_still_clamps_animations() {
        let mut original = element();
        original["animations"] = json!({"future.scalar":{"keys":[
            {"id":"a","time":0,"value":0,"segmentToNext":"linear"},
            {"id":"b","time":100,"value":10,"segmentToNext":"linear"}]},
            "future.discrete":{"keys":[{"id":"d","time":0,"value":"held"},
                {"id":"e","time":100,"value":"later"}]}});
        original["movements"] = json!([{"id":"m","presetId":"p","label":"label",
            "startTime":0,"duration":100,"curveStart":0.25,"curveEnd":0.75,
            "channels":{"future.channel":[{"time":0,"value":2},{"time":1,"value":10}]},
            "params":{"mode":"hold"},"opaque":{"nested":[1,{"x":false}]}}]);
        let next = apply_raw_retime_update(&original, Some(&json!({"rate":2})), "seed").unwrap();
        assert_eq!(
            next,
            apply_raw_retime_update(&original, Some(&json!({"rate":2})), "seed").unwrap()
        );
        let keys = next["animations"]["future.scalar"]["keys"]
            .as_array()
            .unwrap();
        assert_eq!(keys.last().unwrap()["time"], 50);
        assert_eq!(keys.last().unwrap()["value"], 5.0);
        assert_eq!(
            next["animations"]["future.discrete"]["keys"][0]["value"],
            "held"
        );
        assert_eq!(next["movements"][0]["duration"], 50);
        assert_eq!(next["movements"][0]["curveEnd"], 0.5);
        assert_eq!(
            next["movements"][0]["opaque"],
            original["movements"][0]["opaque"]
        );
        original["animations"]["future.scalar"]["keys"][1]["time"] = json!(300);
        let grown = apply_raw_retime_update(&original, Some(&json!({"rate":0.5})), "seed").unwrap();
        let keys = grown["animations"]["future.scalar"]["keys"]
            .as_array()
            .unwrap();
        assert_eq!(keys.last().unwrap()["time"], 200);
        assert_eq!(grown["movements"], original["movements"]);
        original["type"] = json!("audio");
        let audio = apply_raw_retime_update(&original, Some(&json!({"rate":2})), "seed").unwrap();
        assert_eq!(audio["movements"], original["movements"]);
    }

    #[test]
    fn zero_visible_span_and_unsafe_duration() {
        let mut original = element();
        original["sourceDuration"] = json!(10);
        assert_eq!(
            apply_raw_retime_update(&original, Some(&json!({"rate":2})), "op").unwrap()["duration"],
            0
        );
        original["sourceDuration"] = json!(9_007_199_254_740_991_i64);
        assert!(apply_raw_retime_update(&original, Some(&json!({"rate":0.01})), "op").is_err());
        original["sourceDuration"] = json!(1e100);
        assert!(apply_raw_retime_update(&original, None, "op").is_err());
    }

    #[test]
    fn safe_individual_ticks_cannot_form_an_unsafe_element_end() {
        let mut original = element();
        original["startTime"] = json!(9_007_199_254_740_891_i64);
        let snapshot = original.clone();
        assert!(apply_raw_retime_update(&original, Some(&json!({"rate":0.5})), "op").is_err());
        assert_eq!(original, snapshot);
        original["startTime"] = json!(9_007_199_254_740_941_i64);
        let snapshot = original.clone();
        assert!(apply_raw_retime_update(&original, Some(&json!({"rate":2})), "op").is_err());
        assert_eq!(original, snapshot);
    }

    #[test]
    fn malformed_owned_fields_are_rejected_atomically() {
        for raw in [
            json!(4),
            json!({"mode":"future","rate":1}),
            json!({"mode":false,"rate":1}),
            json!({"rate":"2"}),
            json!({"rate":null}),
            json!({"rate":1,"maintainPitch":0}),
            json!({"points":[]}),
            json!({"mode":"curve","points":{}}),
            json!({"mode":"curve","points":[{"id":"a","sourceTime":0.5,"rate":1}]}),
            json!({"mode":"curve","points":[{"id":"a","sourceTime":0,"rate":1,"segmentToNext":"future"}]}),
            json!({"mode":"curve","points":[{"id":"a","sourceTime":0,"rate":1,"leftHandle":{"dt":-1.5,"dv":0}}]}),
            json!({"mode":"curve","points":[{"id":"a","sourceTime":0,"rate":1,"leftHandle":{"dt":1,"dv":0}}]}),
            json!({"mode":"curve","points":[{"id":"a","sourceTime":0,"rate":1,"rightHandle":{"dt":-1,"dv":0}}]}),
            json!({"mode":"curve","points":[{"id":"a","sourceTime":0,"rate":1,"rightHandle":{"dt":9007199254740992_i64,"dv":0}}]}),
            json!({"mode":"curve","points":[{"id":"a","sourceTime":0,"rate":1,"leftHandle":{"dt":0}}]}),
        ] {
            assert!(normalize_raw_retime(Some(&raw)).is_err(), "{raw}");
        }
        let original = element();
        let mut bad = original.clone();
        bad["animations"] = json!(17);
        bad["sourceDuration"] = json!(0);
        assert!(apply_raw_retime_update(&bad, Some(&json!({"rate":2})), "op").is_err());
        assert_eq!(bad["duration"], original["duration"]);
        bad = original.clone();
        bad["movements"] = json!({"bad":true});
        assert!(apply_raw_retime_update(&bad, Some(&json!({"rate":2})), "op").is_err());
        bad = original.clone();
        bad["type"] = json!("image");
        assert!(apply_raw_retime_update(&bad, None, "op").is_err());
    }
}
