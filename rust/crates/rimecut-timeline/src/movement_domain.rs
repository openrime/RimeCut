//! Lossless movement slicing shared by split and retime duration enforcement.
use crate::split_domain::{generated_id, number, tick};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const MAX_TICK: f64 = 9_007_199_254_740_991.0;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct MovementView {
    id: String,
    #[serde(rename = "presetId")]
    _preset_id: String,
    #[serde(rename = "label")]
    _label: String,
    start_time: f64,
    duration: f64,
    curve_start: f64,
    curve_end: f64,
    transition_easing: Option<[f64; 4]>,
    channels: std::collections::HashMap<String, Vec<time::MovementKey>>,
    #[serde(default)]
    params: std::collections::HashMap<String, time::DiscreteParamValue>,
}

fn interval(value: &Value, field: &str) -> Result<f64, String> {
    let value = number(value, field)?;
    if !(0.0..=MAX_TICK).contains(&value) {
        return Err(format!("{field} exceeds the safe tick range"));
    }
    Ok(value)
}

fn interval_json(value: f64) -> Value {
    if value.fract() == 0.0 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

/// Lossless left slice with deterministic operation-scoped boundary identities.
/// Stored intervals may be fractional; the duration boundary is an integer tick.
pub(crate) fn clip_raw_movements(
    movements: &Value,
    duration: i64,
    operation_id: &str,
) -> Result<Option<Value>, String> {
    tick(&json!(duration), "movement clip duration")?;
    let (left, _) = split_movements_inner(movements, duration, operation_id)?;
    Ok((!left.is_empty()).then(|| Value::Array(left)))
}

// Use the canonical sampler, including its <= 1e-9 span rule. Previously this
// module interpolated tiny segments independently, producing different poses.
use time::interpolate_channel as interpolate;

fn validate_easing(easing: &[f64; 4]) -> bool {
    easing.iter().all(|value| value.is_finite())
        && (0.0..=1.0).contains(&easing[0])
        && (0.0..=1.0).contains(&easing[2])
}

fn decode_movement(raw: &Value) -> Result<MovementView, String> {
    let range: MovementView = serde_json::from_value(raw.clone())
        .map_err(|error| format!("invalid movement: {error}"))?;
    interval(&raw["startTime"], "movement startTime")?;
    interval(&raw["duration"], "movement duration")?;
    if range.start_time > MAX_TICK - range.duration {
        return Err("movement end exceeds the safe tick range".into());
    }
    if range.id.is_empty()
        || range.duration <= 0.0
        || !range.curve_start.is_finite()
        || !range.curve_end.is_finite()
        || !(0.0..=1.0).contains(&range.curve_start)
        || !(range.curve_start..=1.0).contains(&range.curve_end)
        || range
            .transition_easing
            .as_ref()
            .is_some_and(|easing| !validate_easing(easing))
    {
        return Err("invalid movement identity, interval, curve window or easing".into());
    }
    for keys in range.channels.values() {
        if keys.is_empty()
            || keys.iter().any(|key| {
                !key.time.is_finite()
                    || !(0.0..=1.0).contains(&key.time)
                    || !key.value.is_finite()
                    || key
                        .easing
                        .as_ref()
                        .is_some_and(|easing| !validate_easing(easing))
            })
            || keys.windows(2).any(|pair| pair[0].time >= pair[1].time)
        {
            return Err("movement channels require ordered finite normalized keys".into());
        }
    }
    for value in range.params.values() {
        if matches!(value, time::DiscreteParamValue::Number(number) if !number.is_finite()) {
            return Err("movement params require finite primitive values".into());
        }
    }
    Ok(range)
}

/// Decode only the owned math view. Authoring must merge into the original raw
/// range, never serialize this projection over opaque range/key metadata.
pub(crate) fn decode_raw_float_movement(raw: &Value) -> Result<time::FloatMovementRange, String> {
    let range = decode_movement(raw)?;
    for (path, value) in &range.params {
        if path == "panorama.mode"
            && !matches!(value, time::DiscreteParamValue::String(mode) if mode == "little-planet" || mode == "erp" || mode == "avm")
        {
            return Err("movement panorama.mode must be little-planet, erp or avm".into());
        }
    }
    Ok(time::FloatMovementRange {
        start_time: range.start_time,
        duration: range.duration,
        curve_start: range.curve_start,
        curve_end: range.curve_end,
        transition_easing: range.transition_easing,
        channels: range.channels,
        params: range.params,
    })
}

pub(crate) fn split_movements(
    raw: &Value,
    split: i64,
    right_id: &str,
) -> Result<(Vec<Value>, Vec<Value>), String> {
    for range in raw.as_array().ok_or("movements must be an array")? {
        tick(&range["startTime"], "movement startTime")?;
        tick(&range["duration"], "movement duration")?;
    }
    split_movements_inner(raw, split, right_id)
}

/// Losslessly split raw movement ranges without requiring integer stored range
/// boundaries.  Callers supply the operation-scoped identity seed.
pub(crate) fn split_raw_movements_at_time(
    raw: &Value,
    split: i64,
    operation_id: &str,
) -> Result<(Vec<Value>, Vec<Value>), String> {
    tick(&json!(split), "movement split time")?;
    split_movements_inner(raw, split, operation_id)
}

fn split_movements_inner(
    raw: &Value,
    split: i64,
    right_id: &str,
) -> Result<(Vec<Value>, Vec<Value>), String> {
    let split = split as f64;
    let raw = raw.as_array().ok_or("movements must be an array")?;
    let mut occupied = HashSet::new();
    let mut ranges = Vec::with_capacity(raw.len());
    for value in raw {
        let typed = decode_movement(value)?;
        if !occupied.insert(typed.id.clone()) {
            return Err("duplicate movement id".into());
        }
        ranges.push((value, typed));
    }
    ranges.sort_by(|(_, a), (_, b)| a.start_time.total_cmp(&b.start_time));
    // Materialize implicit leading holds and outgoing gaps, matching the time
    // owner's prepare_movement_split while retaining every unknown JSON field.
    let mut prepared = Vec::with_capacity(ranges.len() * 2);
    let mut seen_channels = HashSet::new();
    let mut seen_params = HashSet::new();
    for (raw, range) in &ranges {
        if range.start_time > 0.0 {
            let missing_channels: Vec<_> = range
                .channels
                .iter()
                .filter(|(path, _)| !seen_channels.contains(*path))
                .map(|(path, keys)| (path.clone(), keys.clone()))
                .collect();
            let missing_params: Map<String, Value> = range
                .params
                .iter()
                .filter(|(path, _)| !seen_params.contains(*path))
                .map(|(path, value)| {
                    (
                        path.clone(),
                        serde_json::to_value(value).unwrap_or(Value::Null),
                    )
                })
                .collect();
            if !missing_channels.is_empty() || !missing_params.is_empty() {
                let mut hold = (*raw).clone();
                hold["id"] = json!(generated_id(
                    &range.id,
                    right_id,
                    "prepare-leading-missing",
                    "movements",
                    &mut occupied
                ));
                hold["startTime"] = json!(0);
                hold["duration"] = interval_json(range.start_time);
                hold["curveEnd"] = json!(range.curve_start);
                let mut channels = Map::new();
                for (path, keys) in missing_channels {
                    let value =
                        interpolate(&keys, range.curve_start).ok_or("empty movement channel")?;
                    channels.insert(path, json!([{"time":0,"value":value}]));
                }
                hold["channels"] = Value::Object(channels);
                hold["params"] = Value::Object(missing_params);
                prepared.push(hold);
            }
        }
        prepared.push((*raw).clone());
        seen_channels.extend(range.channels.keys().cloned());
        seen_params.extend(range.params.keys().cloned());
        if let Some((_, next)) = ranges
            .iter()
            .find(|(_, candidate)| candidate.start_time > range.start_time)
        {
            let end = range.start_time + range.duration;
            if next.start_time > end {
                let mut gap = (*raw).clone();
                gap["id"] = json!(generated_id(
                    &range.id,
                    right_id,
                    "prepare-gap",
                    "movements",
                    &mut occupied
                ));
                gap["startTime"] = interval_json(end);
                gap["duration"] = interval_json(next.start_time - end);
                gap["curveStart"] = json!(0);
                gap["curveEnd"] = json!(1);
                let mut channels = Map::new();
                for (path, keys) in &range.channels {
                    let start =
                        interpolate(keys, range.curve_end).ok_or("empty movement channel")?;
                    let target = next
                        .channels
                        .get(path)
                        .and_then(|keys| interpolate(keys, next.curve_start))
                        .unwrap_or(start);
                    channels.insert(path.clone(),json!([{"time":0,"value":start,"easing":range.transition_easing.unwrap_or([0.42,0.0,0.58,1.0])},{"time":1,"value":target}]));
                }
                gap["channels"] = Value::Object(channels);
                prepared.push(gap);
            }
        }
    }
    prepared.sort_by(|a, b| {
        a["startTime"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&b["startTime"].as_f64().unwrap_or_default())
    });
    let mut left = Vec::new();
    let mut right = Vec::new();
    let mut completed: Option<Value> = None;
    let mut held_channels = Map::new();
    let mut held_params = Map::new();
    for raw in prepared {
        let start = interval(&raw["startTime"], "movement startTime")?;
        let duration = interval(&raw["duration"], "movement duration")?;
        let end = start + duration;
        let id = raw["id"].as_str().ok_or("missing movement id")?;
        if end <= split {
            let typed = decode_movement(&raw)?;
            for (path, keys) in &typed.channels {
                let terminal =
                    interpolate(keys, typed.curve_end).ok_or("empty movement channel")?;
                held_channels.insert(path.clone(), json!([{"time":0,"value":terminal}]));
            }
            if let Some(params) = raw["params"].as_object() {
                held_params.extend(params.clone());
            }
            completed = Some(raw.clone());
            left.push(raw);
        } else if start < split {
            let curve_start = number(&raw["curveStart"], "movement curveStart")?;
            let curve_end = number(&raw["curveEnd"], "movement curveEnd")?;
            let cut = curve_start + (split - start) / duration * (curve_end - curve_start);
            let mut left_range = raw.clone();
            let source_id = id.to_owned();
            let mut right_range = raw;
            left_range["id"] = json!(generated_id(
                &source_id,
                right_id,
                "left",
                "movements",
                &mut occupied
            ));
            left_range["duration"] = interval_json(split - start);
            left_range["curveEnd"] = json!(cut);
            right_range["id"] = json!(generated_id(
                &source_id,
                right_id,
                "right",
                "movements",
                &mut occupied
            ));
            right_range["startTime"] = json!(0);
            right_range["duration"] = interval_json(end - split);
            right_range["curveStart"] = json!(cut);
            left.push(left_range);
            right.push(right_range);
        } else {
            let mut shifted = raw.clone();
            shifted["id"] = json!(generated_id(
                id,
                right_id,
                "right",
                "movements",
                &mut occupied
            ));
            shifted["startTime"] = interval_json(start - split);
            right.push(shifted);
        }
    }
    if let Some(mut hold) = completed {
        if right.first().is_some_and(|range| range["startTime"] == 0) {
            let first = &mut right[0];
            let mut channels = held_channels;
            if let Some(active_channels) = first["channels"].as_object() {
                for path in active_channels.keys() {
                    channels.remove(path);
                }
            }
            channels.extend(
                first["channels"]
                    .as_object()
                    .ok_or("movement channels must be an object")?
                    .clone(),
            );
            first["channels"] = Value::Object(channels);
            if let Some(active_params) = first["params"].as_object() {
                for path in active_params.keys() {
                    held_params.remove(path);
                }
            }
            held_params.extend(
                first["params"]
                    .as_object()
                    .ok_or("movement params must be an object")?
                    .clone(),
            );
            first["params"] = Value::Object(held_params);
        } else {
            let source = hold["id"].as_str().ok_or("missing hold id")?.to_owned();
            hold["id"] = json!(generated_id(
                &source,
                right_id,
                "right-hold",
                "movements",
                &mut occupied
            ));
            hold["startTime"] = json!(0);
            hold["duration"] = json!(1);
            hold["curveStart"] = hold["curveEnd"].clone();
            hold["channels"] = Value::Object(held_channels);
            hold["params"] = Value::Object(held_params);
            right.insert(0, hold);
        }
    }
    Ok((left, right))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range() -> Value {
        json!({"id":"m","presetId":"p","label":"label","startTime":0,
            "duration":8,"curveStart":0.25,"curveEnd":0.75,
            "channels":{"future.channel":[{"time":0,"value":2,"opaqueKey":{"a":1}},
                {"time":1,"value":10}]},"params":{"mode":"hold"},
            "opaque":{"nested":[1,{"x":false}]}})
    }

    #[test]
    fn authoring_math_view_keeps_fractional_clock_and_visible_window() {
        let mut raw = range();
        raw["startTime"] = json!(0.25);
        raw["duration"] = json!(2.5);
        let view = decode_raw_float_movement(&raw).unwrap();
        assert_eq!(view.start_time, 0.25);
        assert_eq!(view.duration, 2.5);
        let track = time::CompiledMovementTrack::from_float_ranges(vec![view]);
        assert_eq!(track.evaluate_at("future.channel", 0.25, None), Some(4.0));
        assert_eq!(track.evaluate_at("future.channel", 1.5, None), Some(6.0));
        assert_eq!(track.evaluate_at("future.channel", 2.75, None), Some(8.0));
        assert_eq!(
            raw["channels"]["future.channel"][0]["opaqueKey"],
            json!({"a":1})
        );
        assert_eq!(raw["opaque"], json!({"nested":[1,{"x":false}]}));
    }

    #[test]
    fn authoring_decoder_rejects_nonprimitive_params_and_unknown_panorama_modes() {
        for params in [
            json!({"panorama.mode":"unknown"}),
            json!({"panorama.mode":false}),
            json!({"future.param":{"opaque":true}}),
            json!({"future.param":[1,2]}),
        ] {
            let mut raw = range();
            raw["params"] = params;
            assert!(decode_raw_float_movement(&raw).is_err());
        }
        for mode in ["little-planet", "erp", "avm"] {
            let mut raw = range();
            raw["params"] = json!({"panorama.mode":mode,"future.param":false});
            assert!(decode_raw_float_movement(&raw).is_ok());
        }
    }

    #[test]
    fn legacy_slicing_retains_future_panorama_mode_values() {
        let mut raw = range();
        raw["params"]["panorama.mode"] = json!("future-projection");
        assert_eq!(
            clip_raw_movements(&json!([raw.clone()]), 8, "mode-preserve").unwrap(),
            Some(json!([raw]))
        );
    }

    #[test]
    fn untouched_and_empty_left_are_lossless() {
        let raw = json!([range()]);
        assert_eq!(
            clip_raw_movements(&raw, 8, "op").unwrap(),
            Some(raw.clone())
        );
        assert_eq!(clip_raw_movements(&raw, 0, "op").unwrap(), None);
        assert_eq!(clip_raw_movements(&json!([]), 8, "op").unwrap(), None);
    }

    #[test]
    fn clipped_window_preserves_raw_and_uses_explicit_seed() {
        let raw = json!([range()]);
        let mut expected = range();
        expected["id"] = json!("m::split:2:op:left:9:movements");
        expected["duration"] = json!(4);
        expected["curveEnd"] = json!(0.5);
        let result = clip_raw_movements(&raw, 4, "op").unwrap();
        assert_eq!(result, Some(json!([expected])));
        assert_eq!(result, clip_raw_movements(&raw, 4, "op").unwrap());
        assert_ne!(result, clip_raw_movements(&raw, 4, "other").unwrap());
    }

    #[test]
    fn future_channel_materializes_its_leading_hold() {
        let mut future = range();
        future["startTime"] = json!(10);
        let mut expected = future.clone();
        expected["id"] =
            json!("m::split:2:op:prepare-leading-missing:9:movements::split:2:op:left:9:movements");
        expected["startTime"] = json!(0);
        expected["duration"] = json!(4);
        expected["curveEnd"] = json!(0.25);
        expected["channels"] = json!({"future.channel":[{"time":0,"value":4.0}]});
        assert_eq!(
            clip_raw_movements(&json!([future]), 4, "op").unwrap(),
            Some(json!([expected]))
        );
    }

    #[test]
    fn fractional_owned_intervals_remain_fractional_and_raw() {
        let mut fractional = range();
        fractional["duration"] = json!(2.5);
        let raw = json!([fractional.clone()]);
        assert_eq!(
            clip_raw_movements(&raw, 3, "op").unwrap(),
            Some(raw.clone())
        );
        fractional["id"] = json!("m::split:2:op:left:9:movements");
        fractional["duration"] = json!(1);
        fractional["curveEnd"] = json!(0.45);
        assert_eq!(
            clip_raw_movements(&raw, 1, "op").unwrap(),
            Some(json!([fractional]))
        );
    }

    #[test]
    fn malformed_and_overflowing_owned_intervals_fail() {
        for (field, value) in [
            ("duration", json!(0)),
            ("startTime", json!(-1)),
            ("duration", json!(9007199254740992_u64)),
            ("channels", json!({"x":[]})),
        ] {
            let mut malformed = range();
            malformed[field] = value;
            assert!(clip_raw_movements(&json!([malformed]), 0, "op").is_err());
        }
        let mut overflow = range();
        overflow["startTime"] = json!(9007199254740991_u64);
        assert!(clip_raw_movements(&json!([overflow]), 0, "op").is_err());
        assert!(clip_raw_movements(&json!([]), -1, "op").is_err());
    }
}
