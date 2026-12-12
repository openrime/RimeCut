//! Raw-JSON scalar animation evaluation and editing, shared with split slicing.

use serde_json::{json, Value};

#[derive(Clone, Copy)]
pub(crate) struct Point {
    pub(crate) x: f64,
    pub(crate) y: f64,
}

fn lerp(a: Point, b: Point, t: f64) -> Point {
    Point {
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
    }
}

fn number(value: &Value, field: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or_else(|| format!("{field} must be a finite number"))
}

fn key_time(key: &Value) -> Result<i64, String> {
    key["time"]
        .as_i64()
        .ok_or_else(|| "invalid animation key time".into())
}

/// Duration clipping follows the editor's boundary-inclusive left split.
/// Unknown persisted fields are retained rather than schema round-tripped.
pub(crate) fn clamp_raw_animations(
    animations: &Value,
    duration: i64,
    operation_id: &str,
) -> Result<Option<Value>, String> {
    const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
    if !(0..=MAX_SAFE_INTEGER).contains(&duration) {
        return Err("animation duration must be a nonnegative safe integer".into());
    }
    if animations.is_null() {
        return Ok(None);
    }
    let object = animations
        .as_object()
        .ok_or("animations must be an object")?;
    let mut result = serde_json::Map::new();
    for (path, data) in object {
        if matches!(path.as_str(), "bindings" | "channels") {
            continue;
        }
        let base_id = format!("{operation_id}:animation:{}:{path}:left", path.len());
        let mut boundary_id = base_id.clone();
        let mut suffix = 0_u64;
        while contains_animation_id(data, &boundary_id) {
            suffix += 1;
            boundary_id = format!("{base_id}:{suffix}");
        }
        if data.get("keys").is_some() && !data.get("keys").is_some_and(Value::is_array) {
            return Err("animation keys must be an array".into());
        }
        if data.get("keys").is_some_and(Value::is_array) {
            if let Some(channel) = clamp_channel_left(data, duration, &boundary_id)? {
                result.insert(path.clone(), channel);
            }
        } else if let Some(components) = data.as_object() {
            let mut output = components.clone();
            let mut has_keys = false;
            for (name, channel) in components {
                if channel.get("keys").is_some()
                    && !channel.get("keys").is_some_and(Value::is_array)
                {
                    return Err("animation keys must be an array".into());
                }
                if !channel.get("keys").is_some_and(Value::is_array) {
                    continue;
                }
                match clamp_channel_left(channel, duration, &boundary_id)? {
                    Some(channel) => {
                        has_keys = true;
                        output.insert(name.clone(), channel);
                    }
                    None => {
                        output.remove(name);
                    }
                }
            }
            if has_keys {
                result.insert(path.clone(), Value::Object(output));
            }
        }
    }
    Ok((duration > 0 && !result.is_empty()).then_some(Value::Object(result)))
}

fn contains_animation_id(value: &Value, id: &str) -> bool {
    match value {
        Value::Object(object) => {
            object.get("id").and_then(Value::as_str) == Some(id)
                || object
                    .values()
                    .any(|child| contains_animation_id(child, id))
        }
        Value::Array(values) => values.iter().any(|child| contains_animation_id(child, id)),
        _ => false,
    }
}

fn clamp_channel_left(
    channel: &Value,
    duration: i64,
    boundary_id: &str,
) -> Result<Option<Value>, String> {
    const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
    let scalar = is_scalar_channel(channel);
    let mut keys = channel["keys"]
        .as_array()
        .ok_or("animation keys must be an array")?
        .clone();
    for key in &mut keys {
        if !key.is_object() {
            return Err("animation key must be an object".into());
        }
        let time = key_time(key)?;
        if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&time) {
            return Err("animation key time must be a safe integer".into());
        }
        if scalar || key["value"].is_number() {
            number(&key["value"], "animation value")?;
        } else if !(key["value"].is_string() || key["value"].is_boolean()) {
            return Err("animation value must be scalar or discrete".into());
        }
        if scalar {
            // TS scalar normalization defaults to linear, not legacy interpolation.
            if key.get("segmentToNext").is_none_or(Value::is_null) {
                key["segmentToNext"] = json!("linear");
            }
            if !matches!(
                key["segmentToNext"].as_str(),
                Some("linear" | "step" | "bezier")
            ) {
                return Err("unsupported animation segmentToNext".into());
            }
            for name in ["leftHandle", "rightHandle"] {
                if let Some(raw) = key.get(name) {
                    if raw.is_null() {
                        key.as_object_mut()
                            .ok_or("animation key must be an object")?
                            .remove(name);
                    } else {
                        let dt = number(&raw["dt"], "animation handle dt")?;
                        if dt.fract() != 0.0 || dt.abs() > MAX_SAFE_INTEGER as f64 {
                            return Err("animation handle dt must be a safe integer".into());
                        }
                        number(&raw["dv"], "animation handle dv")?;
                    }
                }
            }
        }
    }
    if keys.is_empty() {
        return Ok(None);
    }
    if scalar {
        normalize_keys(&mut keys)?;
    } else {
        keys.sort_by_key(|key| key_time(key).unwrap_or_default());
    }
    let times: Vec<i64> = keys.iter().map(key_time).collect::<Result<_, _>>()?;
    let mut left: Vec<Value> = keys
        .iter()
        .zip(&times)
        .filter(|(_, time)| **time <= duration)
        .map(|(key, _)| key.clone())
        .collect();
    let has_boundary = times.contains(&duration);
    if !has_boundary && !scalar {
        let held_index = times
            .iter()
            .rposition(|time| *time <= duration)
            .unwrap_or(0);
        let held = keys
            .get(held_index)
            .ok_or("animation channel has no keys")?;
        left.push(json!({"id":boundary_id,"time":duration,"value":held["value"]}));
    } else if !has_boundary && scalar {
        let pair_index = times
            .windows(2)
            .position(|pair| pair[0] < duration && pair[1] > duration);
        if let Some(pair) = pair_index.and_then(|index| keys.get(index..index + 2)) {
            let mut normalized = channel.clone();
            normalized["keys"] = Value::Array(keys.clone());
            let value = scalar_value_at(&normalized, duration, 0.0)?;
            if segment(&pair[0]) == "bezier" {
                // Use the same 20-iteration inversion as the TS scalar sampler.
                let points = bezier_cut_with_iterations(&pair[0], &pair[1], duration, 20)?;
                let mut previous = pair[0].clone();
                let mut right_handle = previous
                    .get("rightHandle")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                right_handle["dt"] = json!((points[2].x - points[0].x + 0.5).floor());
                right_handle["dv"] = json!(points[2].y - points[0].y);
                previous["rightHandle"] = right_handle;
                // Correct the legacy TS duplication bug: replace the existing
                // segment start instead of appending a second copy of its ID.
                if let Some(last) = left.last_mut() {
                    *last = previous;
                }
                left.push(json!({"id":boundary_id,"time":duration,"value":value,
                    "leftHandle":{"dt":(points[4].x-points[6].x+0.5).floor(),"dv":points[4].y-points[6].y},
                    "segmentToNext":pair[0]["segmentToNext"],"tangentMode":pair[0]["tangentMode"]}));
            } else {
                left.push(json!({"id":boundary_id,"time":duration,"value":value,"segmentToNext":"linear","tangentMode":"flat"}));
            }
        }
    }
    if left.is_empty() {
        return Ok(None);
    }
    if scalar {
        normalize_keys(&mut left)?;
    }
    let mut result = channel.clone();
    result["keys"] = Value::Array(left);
    Ok(Some(result))
}

pub(crate) fn segment(key: &Value) -> &str {
    key.get("segmentToNext")
        .and_then(Value::as_str)
        .unwrap_or_else(|| match key["interpolation"].as_str() {
            Some("hold") => "step",
            Some("bezier") => "bezier",
            _ => "linear",
        })
}

fn handle(
    key: &Value,
    name: &str,
    default: (f64, f64),
    span: f64,
    right: bool,
) -> Result<(f64, f64), String> {
    let Some(raw) = key.get(name) else {
        return Ok(default);
    };
    let dt = number(&raw["dt"], "animation handle dt")?;
    let dv = number(&raw["dv"], "animation handle dv")?;
    Ok((
        if right {
            dt.clamp(0.0, span)
        } else {
            dt.clamp(-span, 0.0)
        },
        dv,
    ))
}

fn bezier_cut_with_iterations(
    left: &Value,
    right: &Value,
    split: i64,
    iterations: usize,
) -> Result<[Point; 7], String> {
    let x0 = key_time(left)? as f64;
    let x3 = key_time(right)? as f64;
    let y0 = number(&left["value"], "animation value")?;
    let y3 = number(&right["value"], "animation value")?;
    let span = x3 - x0;
    let delta = y3 - y0;
    let rh = handle(left, "rightHandle", (span / 3.0, delta / 3.0), span, true)?;
    let lh = handle(
        right,
        "leftHandle",
        (-span / 3.0, -delta / 3.0),
        span,
        false,
    )?;
    let p0 = Point { x: x0, y: y0 };
    let p1 = Point {
        x: x0 + rh.0,
        y: y0 + rh.1,
    };
    let p2 = Point {
        x: x3 + lh.0,
        y: y3 + lh.1,
    };
    let p3 = Point { x: x3, y: y3 };
    if ![p1.x, p1.y, p2.x, p2.y]
        .iter()
        .all(|value| value.is_finite())
    {
        return Err("animation bezier control points must be finite".into());
    }
    let (mut low, mut high) = (0.0, 1.0);
    for _ in 0..iterations {
        let t = (low + high) / 2.0;
        let q0 = lerp(p0, p1, t);
        let q1 = lerp(p1, p2, t);
        let q2 = lerp(p2, p3, t);
        let point = lerp(lerp(q0, q1, t), lerp(q1, q2, t), t);
        if point.x < split as f64 {
            low = t;
        } else {
            high = t;
        }
    }
    let t = (low + high) / 2.0;
    let q0 = lerp(p0, p1, t);
    let q1 = lerp(p1, p2, t);
    let q2 = lerp(p2, p3, t);
    let r0 = lerp(q0, q1, t);
    let r1 = lerp(q1, q2, t);
    Ok([p0, p3, q0, q2, r0, r1, lerp(r0, r1, t)])
}

pub(crate) fn bezier_cut(left: &Value, right: &Value, split: i64) -> Result<[Point; 7], String> {
    // Preserve split's existing precision; interactive scalar sampling uses TS's 20 iterations.
    bezier_cut_with_iterations(left, right, split, 52)
}

fn is_scalar_channel(channel: &Value) -> bool {
    let Some(object) = channel.as_object() else {
        return false;
    };
    object.contains_key("extrapolation")
        || channel["keys"]
            .as_array()
            .is_some_and(|keys| keys.iter().any(|key| key.get("segmentToNext").is_some()))
}

fn sorted_keys(channel: &Value) -> Result<Vec<&Value>, String> {
    let Some(raw) = channel.get("keys") else {
        return Ok(Vec::new());
    };
    let keys = raw.as_array().ok_or("animation keys must be an array")?;
    let mut sorted = Vec::with_capacity(keys.len());
    for key in keys {
        if !key.is_object() {
            return Err("animation key must be an object".into());
        }
        key_time(key)?;
        number(&key["value"], "animation value")?;
        for name in ["leftHandle", "rightHandle"] {
            if let Some(raw) = key.get(name) {
                number(&raw["dt"], "animation handle dt")?;
                number(&raw["dv"], "animation handle dv")?;
            }
        }
        if !matches!(segment(key), "linear" | "step" | "bezier") {
            return Err("unsupported animation segmentToNext".into());
        }
        sorted.push(key);
    }
    sorted.sort_by_key(|key| key_time(key).unwrap_or_default());
    Ok(sorted)
}

fn finite_result(value: f64) -> Result<f64, String> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err("animation value must be a finite number".into())
    }
}

fn extrapolate(
    edge: &Value,
    neighbor: Option<&&Value>,
    time: i64,
    linear: bool,
) -> Result<f64, String> {
    let edge_value = number(&edge["value"], "animation value")?;
    let Some(neighbor) = neighbor.filter(|_| linear) else {
        return Ok(edge_value);
    };
    let edge_time = key_time(edge)? as f64;
    let span = key_time(neighbor)? as f64 - edge_time;
    if span == 0.0 {
        return Ok(edge_value);
    }
    finite_result(
        edge_value
            + (time as f64 - edge_time) / span
                * (number(&neighbor["value"], "animation value")? - edge_value),
    )
}

pub(crate) fn scalar_value_at(channel: &Value, time: i64, fallback: f64) -> Result<f64, String> {
    // Numeric-looking legacy/discrete channels must not animate numeric properties.
    if !is_scalar_channel(channel) {
        return Ok(fallback);
    }
    let keys = sorted_keys(channel)?;
    let Some(first) = keys.first() else {
        return Ok(fallback);
    };
    let last = keys[keys.len() - 1];
    let first_time = key_time(first)?;
    let last_time = key_time(last)?;
    if time < first_time {
        return extrapolate(
            first,
            keys.get(1),
            time,
            channel["extrapolation"]["before"] == "linear",
        );
    }
    if time > last_time {
        let previous = keys.len().checked_sub(2).and_then(|index| keys.get(index));
        return extrapolate(
            last,
            previous,
            time,
            channel["extrapolation"]["after"] == "linear",
        );
    }
    if time == first_time {
        return number(&first["value"], "animation value");
    }
    if time == last_time {
        return number(&last["value"], "animation value");
    }
    for pair in keys.windows(2) {
        let left_time = key_time(pair[0])?;
        let right_time = key_time(pair[1])?;
        if time == right_time {
            return number(&pair[1]["value"], "animation value");
        }
        if time < left_time || time > right_time {
            continue;
        }
        let left_value = number(&pair[0]["value"], "animation value")?;
        if segment(pair[0]) == "step" {
            return Ok(left_value);
        }
        let right_value = number(&pair[1]["value"], "animation value")?;
        let span = right_time as f64 - left_time as f64;
        if span == 0.0 {
            return Ok(right_value);
        }
        if segment(pair[0]) == "linear" {
            let progress = ((time as f64 - left_time as f64) / span).clamp(0.0, 1.0);
            return finite_result(left_value + (right_value - left_value) * progress);
        }
        return finite_result(bezier_cut_with_iterations(pair[0], pair[1], time, 20)?[6].y);
    }
    number(&last["value"], "animation value")
}

fn normalize_keys(keys: &mut [Value]) -> Result<(), String> {
    keys.sort_by_key(|key| key_time(key).unwrap_or_default());
    for index in 0..keys.len() {
        let time = key_time(&keys[index])? as f64;
        let before = index
            .checked_sub(1)
            .map(|i| key_time(&keys[i]))
            .transpose()?;
        let after = keys.get(index + 1).map(key_time).transpose()?;
        let key = &mut keys[index];
        if key.get("segmentToNext").is_none_or(Value::is_null) {
            let segment = json!(segment(key));
            key["segmentToNext"] = segment;
        }
        if key.get("tangentMode").is_none_or(Value::is_null) {
            key["tangentMode"] = json!("flat");
        }
        for (name, neighbor, right) in [("leftHandle", before, false), ("rightHandle", after, true)]
        {
            let Some(neighbor) = neighbor else {
                key.as_object_mut()
                    .ok_or("animation key must be an object")?
                    .remove(name);
                continue;
            };
            if key.get(name).is_none() {
                continue;
            }
            let span = (neighbor as f64 - time).abs().max(1.0);
            let (dt, _) = handle(key, name, (0.0, 0.0), span, right)?;
            let raw_dt = number(&key[name]["dt"], "animation handle dt")?;
            if dt != raw_dt {
                key[name]["dt"] = json!(dt);
            }
        }
    }
    Ok(())
}

pub(crate) fn normalize_raw_scalar_channel(channel: &Value) -> Result<Value, String> {
    let mut keys: Vec<Value> = sorted_keys(channel)?.into_iter().cloned().collect();
    normalize_keys(&mut keys)?;
    let mut result = channel
        .as_object()
        .ok_or("animation channel must be an object")?
        .clone();
    result.insert("keys".into(), Value::Array(keys));
    Ok(Value::Object(result))
}

pub(crate) fn upsert_scalar_key(
    channel: &Value,
    key_id: &str,
    time: i64,
    value: f64,
    interpolation: Option<&str>,
) -> Result<Value, String> {
    finite_result(value)?;
    let override_segment = match interpolation {
        Some("hold") => Some("step"),
        Some("linear") => Some("linear"),
        Some("bezier") => Some("bezier"),
        None => None,
        Some(_) => return Err("unsupported animation interpolation".into()),
    };
    let mut keys: Vec<Value> = sorted_keys(channel)?.into_iter().cloned().collect();
    normalize_keys(&mut keys)?;
    let by_id = keys
        .iter()
        .position(|key| key["id"].as_str() == Some(key_id));
    // TS isNearlySameTime is exact equality after the integer-tick migration.
    let index = by_id.or_else(|| keys.iter().position(|key| key_time(key).ok() == Some(time)));
    if let Some(index) = index {
        let key = &mut keys[index];
        key["value"] = json!(value);
        if by_id.is_some() {
            key["time"] = json!(time);
        }
        if let Some(segment) = override_segment {
            key["segmentToNext"] = json!(segment);
        }
    } else {
        keys.push(json!({
            "id": key_id,
            "time": time,
            "value": value,
            "segmentToNext": override_segment.unwrap_or("linear"),
            "tangentMode": "flat"
        }));
    }
    normalize_keys(&mut keys)?;
    let mut result = match channel {
        Value::Null => json!({}),
        Value::Object(object) => Value::Object(
            object
                .iter()
                .filter(|(name, _)| name.as_str() != "keys")
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect(),
        ),
        _ => return Err("animation channel must be an object".into()),
    };
    result["keys"] = Value::Array(keys);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn duration_clamp_rejects_nonarray_owned_keys_atomically() {
        for malformed in [json!({}), Value::Null, json!("invalid")] {
            for duration in [0, 5] {
                for input in [
                    json!({"p":{"keys":malformed}}),
                    json!({"p":{"custom":{"keep":true},"x":{"keys":malformed},"y":{"keys":[{"time":0,"value":true}]}}}),
                ] {
                    let before = input.clone();
                    assert_eq!(
                        clamp_raw_animations(&input, duration, "op"),
                        Err("animation keys must be an array".into())
                    );
                    assert_eq!(input, before);
                }
            }
        }
    }

    #[test]
    fn duration_clamp_scalar_retains_negative_keys_and_does_not_extend_outside_span() {
        let input = json!({"unknown":{"custom":true,"keys":[
            {"id":"same","time":8,"value":9,"segmentToNext":"linear","rightHandle":{"dt":3,"dv":1}},
            {"id":"same","time":-2,"value":1,"segmentToNext":"step","leftHandle":{"dt":-3,"dv":0}}
        ]}});
        assert_eq!(
            clamp_raw_animations(&input, 20, "op").unwrap(),
            Some(json!({"unknown":{"custom":true,"keys":[
                {"id":"same","time":-2,"value":1,"segmentToNext":"step","tangentMode":"flat"},
                {"id":"same","time":8,"value":9,"segmentToNext":"linear","tangentMode":"flat"}
            ]}}))
        );
        assert_eq!(
            clamp_raw_animations(
                &json!({"p":{"keys":[{"time":8,"value":9,"segmentToNext":"linear"}]}}),
                4,
                "op"
            )
            .unwrap(),
            None
        );
    }

    #[test]
    fn duration_clamp_linear_inside_and_duplicate_times_have_fixed_order() {
        let input = json!({"p":{"keys":[
            {"id":"dup","time":0,"value":1,"segmentToNext":"step"},
            {"id":"dup","time":0,"value":3,"segmentToNext":"linear"},
            {"id":"end","time":10,"value":13,"segmentToNext":"linear"}
        ]}});
        assert_eq!(
            clamp_raw_animations(&input, 5, "op").unwrap(),
            Some(json!({"p":{"keys":[
                {"id":"dup","time":0,"value":1,"segmentToNext":"step","tangentMode":"flat"},
                {"id":"dup","time":0,"value":3,"segmentToNext":"linear","tangentMode":"flat"},
                {"id":"op:animation:1:p:left","time":5,"value":8.0,"segmentToNext":"linear","tangentMode":"flat"}
            ]}}))
        );
    }

    #[test]
    fn duration_clamp_discrete_holds_outside_and_cleans_reserved_paths() {
        let input = json!({"bindings":{"keys":[false]},"channels":{},"opaque":{"x":1},"empty":{"keys":[]},
            "custom":{"metadata":{"keep":true},"position":{"extra":4,"keys":[{"id":"a","time":12,"value":"held","custom":1}]},
                "z":{"keys":[{"id":"z","time":-1,"value":false}]}}});
        assert_eq!(
            clamp_raw_animations(&input, 5, "op").unwrap(),
            Some(json!({"custom":{
                "metadata":{"keep":true},"position":{"extra":4,"keys":[{"id":"op:animation:6:custom:left","time":5,"value":"held"}]},
                "z":{"keys":[{"id":"z","time":-1,"value":false},{"id":"op:animation:6:custom:left","time":5,"value":false}]}
            }}))
        );
    }

    #[test]
    fn duration_clamp_rejects_malformed_owned_values_and_invalid_duration_atomically() {
        for key in [
            json!({"time":0.5,"value":1}),
            json!({"time":9007199254740992_i64,"value":1}),
            json!({"time":0,"value":null}),
            json!({"time":0,"value":1,"segmentToNext":"linear","rightHandle":{"dt":1,"dv":null}}),
        ] {
            let input = json!({"p":{"keys":[key]}});
            let before = input.clone();
            assert!(clamp_raw_animations(&input, 4, "op").is_err());
            assert_eq!(input, before);
        }
        assert!(clamp_raw_animations(&Value::Null, -1, "op").is_err());
        assert!(clamp_raw_animations(&Value::Null, 9007199254740992_i64, "op").is_err());
        assert_eq!(clamp_raw_animations(&json!({}), 5, "op").unwrap(), None);
        assert!(clamp_raw_animations(&json!({"p":{"keys":[null]}}), 0, "op").is_err());
        assert!(clamp_raw_animations(&json!(17), 0, "op").is_err());
    }

    #[test]
    fn duration_clamp_bezier_subdivision_does_not_synthesize_duplicate_ids() {
        let channel = json!({"extra":true,"keys":[
            {"id":"a","time":0,"value":0,"segmentToNext":"bezier","rightHandle":{"dt":400,"dv":400,"custom":true}},
            {"id":"b","time":1200,"value":1200,"segmentToNext":"linear","leftHandle":{"dt":-400,"dv":-400}}
        ]});
        let clipped = clamp_raw_animations(&json!({"p":channel}), 600, "op")
            .unwrap()
            .unwrap();
        assert_eq!(clipped["p"]["keys"].as_array().unwrap().len(), 2);
        assert_eq!(clipped["p"]["keys"][0]["id"], "a");
        assert_eq!(clipped["p"]["keys"][1]["id"], "op:animation:1:p:left");
        assert_eq!(clipped["p"]["keys"][0]["rightHandle"]["custom"], true);
        for time in [0, 100, 400, 600] {
            assert!(
                (scalar_value_at(&channel, time, -1.0).unwrap()
                    - scalar_value_at(&clipped["p"], time, -1.0).unwrap())
                .abs()
                    < 0.01
            );
        }
    }

    #[test]
    fn duration_clamp_existing_boundary_normalizes_handles_without_sampling() {
        let input = json!({"p":{"keys":[
            {"id":"a","time":0,"value":1,"segmentToNext":"linear","rightHandle":{"dt":99,"dv":2,"custom":true}},
            {"id":"b","time":5,"value":7,"segmentToNext":"linear","leftHandle":{"dt":-99,"dv":3,"custom":false},"rightHandle":{"dt":2,"dv":4}}
        ]}});
        assert_eq!(
            clamp_raw_animations(&input, 5, "op").unwrap(),
            Some(json!({"p":{"keys":[
                {"id":"a","time":0,"value":1,"segmentToNext":"linear","tangentMode":"flat","rightHandle":{"dt":5.0,"dv":2,"custom":true}},
                {"id":"b","time":5,"value":7,"segmentToNext":"linear","tangentMode":"flat","leftHandle":{"dt":-5.0,"dv":3,"custom":false}}
            ]}}))
        );
    }

    #[test]
    fn duration_clamp_boundary_ids_are_deterministic_and_collision_free() {
        let input = json!({"p":{"keys":[{"id":"op:animation:1:p:left","time":0,"value":"a"}]}});
        let expected = Some(json!({"p":{"keys":[
            {"id":"op:animation:1:p:left","time":0,"value":"a"},
            {"id":"op:animation:1:p:left:1","time":5,"value":"a"}
        ]}}));
        assert_eq!(clamp_raw_animations(&input, 5, "op").unwrap(), expected);
        assert_eq!(clamp_raw_animations(&input, 5, "op").unwrap(), expected);
    }

    fn close(actual: f64, expected: f64) {
        // TS's 20-step time inversion has finite resolution, even for straight x controls.
        assert!((actual - expected).abs() < 1e-4, "{actual} != {expected}");
    }

    #[test]
    fn scalar_discrimination_and_empty_channels_use_fallback() {
        for channel in [
            Value::Null,
            json!({"keys": []}),
            json!({"keys": [{"id":"a","time":0,"value":3}]}),
            json!({"keys": [{"id":"a","time":0,"value":"text"}]}),
        ] {
            close(scalar_value_at(&channel, 4, 17.0).unwrap(), 17.0);
        }
    }

    #[test]
    fn scalar_linear_step_and_exact_key_values() {
        let mut channel = json!({"keys": [
            {"id":"b","time":20,"value":18,"segmentToNext":"linear"},
            {"id":"a","time":0,"value":2,"segmentToNext":"linear"}
        ]});
        close(scalar_value_at(&channel, 5, 0.0).unwrap(), 6.0);
        close(scalar_value_at(&channel, -5, 0.0).unwrap(), 2.0);
        close(scalar_value_at(&channel, 25, 0.0).unwrap(), 18.0);
        channel["keys"][1]["segmentToNext"] = json!("step");
        close(scalar_value_at(&channel, 19, 0.0).unwrap(), 2.0);
        close(scalar_value_at(&channel, 20, 0.0).unwrap(), 18.0);
        channel["keys"][1]
            .as_object_mut()
            .unwrap()
            .remove("segmentToNext");
        channel["keys"][1]["interpolation"] = json!("hold");
        close(scalar_value_at(&channel, 19, 0.0).unwrap(), 2.0);
    }

    #[test]
    fn scalar_edge_extrapolation_uses_secants_independently() {
        let mut channel = json!({"extrapolation":{"before":"linear","after":"hold"},"keys":[
            {"id":"a","time":10,"value":2,"segmentToNext":"step"},
            {"id":"b","time":30,"value":10,"segmentToNext":"bezier"}
        ]});
        close(scalar_value_at(&channel, 0, 0.0).unwrap(), -2.0);
        close(scalar_value_at(&channel, 40, 0.0).unwrap(), 10.0);
        channel["extrapolation"] = json!({"before":"hold","after":"linear"});
        close(scalar_value_at(&channel, 0, 0.0).unwrap(), 2.0);
        close(scalar_value_at(&channel, 40, 0.0).unwrap(), 14.0);
    }

    #[test]
    fn scalar_bezier_has_independent_numeric_oracles() {
        // x(u) = 12u, y(u) = 12u^2: at time 3, u = 1/4.
        let channel = json!({"keys":[
            {"id":"a","time":0,"value":0,"segmentToNext":"bezier","rightHandle":{"dt":4,"dv":0}},
            {"id":"b","time":12,"value":12,"segmentToNext":"linear","leftHandle":{"dt":-4,"dv":-8}}
        ]});
        close(scalar_value_at(&channel, 3, 0.0).unwrap(), 0.75);
        // Equal endpoint values do not imply a constant Bezier segment.
        let excursion = json!({"keys":[
            {"id":"a","time":0,"value":5,"segmentToNext":"bezier","rightHandle":{"dt":4,"dv":8}},
            {"id":"b","time":12,"value":5,"segmentToNext":"linear","leftHandle":{"dt":-4,"dv":8}}
        ]});
        close(scalar_value_at(&excursion, 6, 0.0).unwrap(), 11.0);
        let default_handles = json!({"extrapolation":{},"keys":[
            {"id":"a","time":0,"value":2,"segmentToNext":"bezier"},
            {"id":"b","time":12,"value":14}
        ]});
        close(scalar_value_at(&default_handles, 3, 0.0).unwrap(), 5.0);
    }

    #[test]
    fn bezier_handle_time_limits_are_segment_local() {
        // Clamped x controls are 0,12,0,12: symmetry fixes u = 1/2 at x=6.
        let channel = json!({"keys":[
            {"id":"a","time":0,"value":0,"segmentToNext":"bezier","rightHandle":{"dt":100,"dv":4}},
            {"id":"b","time":12,"value":8,"segmentToNext":"linear","leftHandle":{"dt":-100,"dv":-4}}
        ]});
        close(scalar_value_at(&channel, 6, 0.0).unwrap(), 4.0);
    }

    #[test]
    fn invalid_numeric_keys_and_handles_are_rejected() {
        for channel in [
            json!({"extrapolation":{},"keys":[{"time":0,"value":null}]}),
            json!({"extrapolation":{},"keys":[{"time":0.5,"value":1}]}),
            json!({"extrapolation":{},"keys":[{"time":0,"value":1,"rightHandle":{"dt":null,"dv":0}}]}),
        ] {
            assert!(scalar_value_at(&channel, 0, 0.0).is_err());
        }
        assert!(upsert_scalar_key(&Value::Null, "a", 0, f64::INFINITY, None).is_err());
    }

    #[test]
    fn upsert_reuses_time_and_preserves_raw_metadata_and_handles() {
        let channel = json!({"extension":{"opaque":true},"extrapolation":{"before":"linear","after":"hold","future":7},"keys":[
            {"id":"a","time":0,"value":1,"segmentToNext":"bezier","tangentMode":"broken","rightHandle":{"dt":4,"dv":3,"tag":9},"custom":"keep"},
            {"id":"b","time":12,"value":2,"segmentToNext":"linear","leftHandle":{"dt":-4,"dv":-3}}
        ]});
        let updated = upsert_scalar_key(&channel, "unused", 0, 7.0, None).unwrap();
        assert_eq!(updated["extension"], channel["extension"]);
        assert_eq!(updated["extrapolation"], channel["extrapolation"]);
        let key = &updated["keys"][0];
        assert_eq!(key["id"], "a");
        assert_eq!(key["time"], 0);
        assert_eq!(key["custom"], "keep");
        assert_eq!(key["rightHandle"], channel["keys"][0]["rightHandle"]);
        assert_eq!(key["tangentMode"], "broken");
        assert_eq!(key["segmentToNext"], "bezier");
        assert_eq!(key["value"], 7.0);
    }

    #[test]
    fn upsert_id_precedes_time_and_override_only_changes_segment() {
        let channel = json!({"keys":[
            {"id":"a","time":0,"value":1,"segmentToNext":"bezier","tangentMode":"broken","custom":3},
            {"id":"b","time":12,"value":2,"segmentToNext":"linear"}
        ]});
        let updated = upsert_scalar_key(&channel, "a", 2, 7.0, Some("hold")).unwrap();
        assert_eq!(updated["keys"][0]["id"], "a");
        assert_eq!(updated["keys"][0]["time"], 2);
        assert_eq!(updated["keys"][0]["segmentToNext"], "step");
        assert_eq!(updated["keys"][0]["tangentMode"], "broken");
        assert_eq!(updated["keys"][0]["custom"], 3);
        let inserted = upsert_scalar_key(&updated, "c", 3, 4.0, None).unwrap();
        assert_eq!(inserted["keys"].as_array().unwrap().len(), 3);
        assert_eq!(inserted["keys"][1]["id"], "c");
        assert_eq!(inserted["keys"][1]["segmentToNext"], "linear");
        assert_eq!(inserted["keys"][1]["tangentMode"], "flat");
    }

    #[test]
    fn upsert_normalizes_handle_spans_and_removes_outer_handles() {
        let channel = json!({"keys":[
            {"id":"a","time":0,"value":1,"segmentToNext":"bezier","leftHandle":{"dt":-1,"dv":0},"rightHandle":{"dt":100,"dv":3,"custom":true}},
            {"id":"b","time":12,"value":2,"segmentToNext":"linear","leftHandle":{"dt":-100,"dv":-3},"rightHandle":{"dt":1,"dv":0}}
        ]});
        let updated = upsert_scalar_key(&channel, "c", 6, 3.0, None).unwrap();
        assert!(updated["keys"][0].get("leftHandle").is_none());
        assert!(updated["keys"][2].get("rightHandle").is_none());
        assert_eq!(updated["keys"][0]["rightHandle"]["dt"], 6.0);
        assert_eq!(updated["keys"][0]["rightHandle"]["custom"], true);
        assert_eq!(updated["keys"][2]["leftHandle"]["dt"], -6.0);
    }
}

#[cfg(test)]
mod shared_cut_tests {
    use super::*;

    #[test]
    fn split_cut_retains_de_casteljau_control_geometry() {
        let left = json!({"time":0,"value":0,"rightHandle":{"dt":4,"dv":0}});
        let right = json!({"time":12,"value":12,"leftHandle":{"dt":-4,"dv":-8}});
        let cut = bezier_cut(&left, &right, 3).unwrap();
        let expected = [
            (0.0, 0.0),
            (12.0, 12.0),
            (1.0, 0.0),
            (9.0, 6.0),
            (2.0, 0.25),
            (6.0, 2.25),
            (3.0, 0.75),
        ];
        for (actual, (x, y)) in cut.iter().zip(expected) {
            assert!((actual.x - x).abs() < 1e-12);
            assert!((actual.y - y).abs() < 1e-12);
        }
    }

    #[test]
    fn missing_scalar_defaults_and_single_key_extrapolation() {
        let channel = json!({"extrapolation":{"before":"linear","after":"linear"},"keys":[
            {"id":"only","time":10,"value":6}
        ]});
        for time in [-20, 10, 30] {
            assert_eq!(scalar_value_at(&channel, time, 0.0).unwrap(), 6.0);
        }
        let created = upsert_scalar_key(&Value::Null, "new", 10, 3.0, None).unwrap();
        assert_eq!(created["keys"][0]["segmentToNext"], "linear");
        assert_eq!(created["keys"][0]["tangentMode"], "flat");
        assert_eq!(scalar_value_at(&created, 20, 0.0).unwrap(), 3.0);
    }
}
