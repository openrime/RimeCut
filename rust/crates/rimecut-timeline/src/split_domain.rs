//! Lossless split slicing shared by native edits and the Web WASM edit bridge.
//!
//! Only fields whose domain changes at the cut are mutated. In particular, this
//! module must not round-trip elements, channels, or movements through typed
//! scene structs: those structs cannot describe every opaque graphic payload.

use crate::animation_domain::{bezier_cut, segment};
use crate::movement_domain::split_movements;
use serde_json::{json, Value};
use std::collections::HashSet;

const MAX_TICK: i64 = 9_007_199_254_740_991;

pub(crate) fn tick(value: &Value, field: &str) -> Result<i64, String> {
    value
        .as_i64()
        .filter(|value| (0..=MAX_TICK).contains(value))
        .ok_or_else(|| format!("{field} must be a non-negative safe integer"))
}

pub(crate) fn number(value: &Value, field: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or_else(|| format!("{field} must be a finite number"))
}

pub(crate) fn checked_add(a: i64, b: i64, field: &str) -> Result<i64, String> {
    a.checked_add(b)
        .filter(|value| (0..=MAX_TICK).contains(value))
        .ok_or_else(|| format!("{field} exceeds the safe tick range"))
}

fn snap(value: f64, field: &str) -> Result<i64, String> {
    if !value.is_finite() || value < 0.0 || value.round() > MAX_TICK as f64 {
        return Err(format!("{field} exceeds the safe tick range"));
    }
    Ok(value.round() as i64)
}

/// Length-prefixed seeds avoid ambiguous user IDs; the command's explicit right
/// ID scopes generated identities so a later cut of the original left is fresh.
pub(crate) fn generated_id(
    source: &str,
    right_id: &str,
    side: &str,
    path: &str,
    occupied: &mut HashSet<String>,
) -> String {
    let base = format!(
        "{source}::split:{}:{right_id}:{side}:{}:{path}",
        right_id.len(),
        path.len()
    );
    let mut candidate = base.clone();
    let mut suffix = 0_u64;
    while !occupied.insert(candidate.clone()) {
        suffix += 1;
        candidate = format!("{base}:{suffix}");
    }
    candidate
}

pub(crate) fn split_element(
    element: &Value,
    split_at: i64,
    right_id: &str,
    explicit_intent: bool,
) -> Result<(Value, Value), String> {
    if !element.is_object() {
        return Err("split element must be an object".into());
    }
    let start = tick(&element["startTime"], "startTime")?;
    let duration = tick(&element["duration"], "duration")?;
    let end = checked_add(start, duration, "element end")?;
    if split_at <= start || split_at >= end {
        return Err(format!(
            "splitAtTime {split_at} must lie strictly inside [{start}, {end})"
        ));
    }
    let trim_start = tick(&element["trimStart"], "trimStart")?;
    let trim_end = tick(&element["trimEnd"], "trimEnd")?;
    let name = match element.get("name") {
        None => "",
        Some(value) => value.as_str().ok_or("element name must be a string")?,
    };
    let kind = element["type"]
        .as_str()
        .ok_or("element type must be a string")?;
    let retimable = matches!(kind, "video" | "audio");
    let mapping = if retimable {
        match element.get("retime") {
            None => time::CompiledRetime::constant(1.0),
            Some(raw) => {
                // The schema's untagged constant alternative otherwise accepts a
                // malformed curve containing `rate`; select the mode explicitly.
                if let Some(mode) = raw.get("mode").and_then(Value::as_str) {
                    if !matches!(mode, "curve" | "constant") {
                        return Err("retime mode must be curve or constant".into());
                    }
                } else if raw.get("mode").is_some() {
                    return Err("retime mode must be a string".into());
                }
                if raw.get("mode").is_none()
                    || raw.get("mode").and_then(Value::as_str) == Some("constant")
                {
                    let rate = number(&raw["rate"], "retime rate")?;
                    if !(time::MIN_RETIME_RATE..=time::MAX_RETIME_RATE).contains(&rate) {
                        return Err("retime rate is outside the supported range".into());
                    }
                } else if !raw.get("points").is_some_and(Value::is_array) {
                    return Err("retime curve points must be an array".into());
                }
                let config = if raw.get("mode").and_then(Value::as_str) == Some("curve") {
                    crate::schema::RetimeConfig::Curve(
                        serde_json::from_value(raw.clone())
                            .map_err(|error| format!("invalid retime curve: {error}"))?,
                    )
                } else {
                    crate::schema::RetimeConfig::Constant(
                        serde_json::from_value(raw.clone())
                            .map_err(|error| format!("invalid constant retime: {error}"))?,
                    )
                };
                config
                    .compile()
                    .map_err(|error| format!("invalid retime: {error}"))?
            }
        }
    } else {
        time::CompiledRetime::constant(1.0)
    };
    let left_duration = split_at - start;
    // Snap the source cut once. The right source span is the remainder, not a
    // second independently mapped duration. sourceDuration is authoritative.
    let left_span = snap(
        mapping.clip_to_source(left_duration as f64, trim_start as f64, 1.0),
        "left source span",
    )?;
    // Additive intent opts into sourceDuration; omitted-all preserves replay of
    // journals recorded before the full split domain reached this owner.
    let total_span = if explicit_intent && retimable && element.get("sourceDuration").is_some() {
        let source_duration = tick(&element["sourceDuration"], "sourceDuration")?;
        source_duration
            .checked_sub(trim_start)
            .and_then(|span| span.checked_sub(trim_end))
            .filter(|span| *span >= 0)
            .ok_or("sourceDuration is smaller than the trims")?
    } else {
        snap(
            mapping.clip_to_source(duration as f64, trim_start as f64, 1.0),
            "total source span",
        )?
    };
    let right_span = total_span
        .checked_sub(left_span)
        .filter(|span| *span >= 0)
        .ok_or("split source span exceeds the available source duration")?;
    let mut left = element.clone();
    let mut right = element.clone();
    left["duration"] = json!(left_duration);
    left["trimEnd"] = json!(checked_add(trim_end, right_span, "left trimEnd")?);
    left["name"] = json!(format!("{name} (left)"));
    right["id"] = json!(right_id);
    right["startTime"] = json!(split_at);
    right["duration"] = json!(end - split_at);
    right["trimStart"] = json!(checked_add(trim_start, left_span, "right trimStart")?);
    right["name"] = json!(format!("{name} (right)"));
    // Stored omitted-all commands historically copied opaque animation and
    // movement payloads unchanged, including pre-normalized tick channels.
    // Production intent fields opt into strict, fully sliced domain semantics.
    if !explicit_intent {
        return Ok((left, right));
    }
    if let Some(animations) = element.get("animations") {
        if !animations.is_null() {
            if !animations.is_object() {
                return Err("animations must be an object".into());
            }
            let (left_animations, right_animations) = split_animation_data(
                animations,
                left_duration,
                duration,
                right_id,
                "animations",
                None,
            )?;
            left["animations"] = left_animations;
            right["animations"] = right_animations;
        }
    }
    if let Some(movements) = element.get("movements") {
        if !movements.is_null() {
            let (left_movements, right_movements) =
                split_movements(movements, left_duration, right_id)?;
            left["movements"] = Value::Array(left_movements);
            right["movements"] = Value::Array(right_movements);
        }
    }
    Ok((left, right))
}

fn property_boundary_ids(data: &Value, right_id: &str, path: &str) -> (String, String) {
    fn collect(data: &Value, ids: &mut HashSet<String>) {
        match data {
            Value::Array(values) => {
                for value in values {
                    collect(value, ids);
                }
            }
            Value::Object(object) => {
                if let Some(id) = data["id"].as_str() {
                    ids.insert(id.to_owned());
                }
                for (name, child) in object {
                    if !name.starts_with('$') {
                        collect(child, ids);
                    }
                }
            }
            _ => {}
        }
    }
    let mut occupied = HashSet::new();
    collect(data, &mut occupied);
    let seed = occupied
        .iter()
        .min()
        .cloned()
        .unwrap_or_else(|| "boundary".into());
    let left = generated_id(&seed, right_id, "left", path, &mut occupied);
    let right = generated_id(&seed, right_id, "right", path, &mut occupied);
    (left, right)
}

fn split_animation_data(
    data: &Value,
    split: i64,
    duration: i64,
    right_id: &str,
    path: &str,
    shared_ids: Option<(&str, &str)>,
) -> Result<(Value, Value), String> {
    if let Some(keys) = data.as_array() {
        let keyframe_like = keys.iter().any(|key| {
            key.is_object()
                && (key.get("id").is_some()
                    || key.get("time").is_some()
                    || key.get("value").is_some())
        });
        if keyframe_like {
            if !keys.iter().all(|key| {
                key.is_object()
                    && key.get("id").is_some()
                    && key.get("time").is_some()
                    && key.get("value").is_some()
            }) {
                return Err("animation keyframe array contains malformed data".into());
            }
            let wrapper = json!({"keys":data});
            let (mut left, mut right) =
                split_channel(&wrapper, split, duration, right_id, path, shared_ids)?;
            return Ok((left["keys"].take(), right["keys"].take()));
        }
        return Ok((data.clone(), data.clone()));
    }
    let Some(object) = data.as_object() else {
        return Ok((data.clone(), data.clone()));
    };
    if object.contains_key("keys") {
        return split_channel(data, split, duration, right_id, path, shared_ids);
    }
    let mut left = object.clone();
    let mut right = object.clone();
    for (name, child) in object {
        if name.starts_with('$') {
            continue;
        }
        let child_path = format!("{path}/{}:{name}", name.len());
        // One boundary pair per top-level animation property, shared by all
        // of its numeric/discrete components but never by distinct properties.
        let owned_ids = shared_ids
            .is_none()
            .then(|| property_boundary_ids(child, right_id, &child_path));
        let ids = shared_ids.or_else(|| {
            owned_ids
                .as_ref()
                .map(|(left, right)| (left.as_str(), right.as_str()))
        });
        let (left_child, right_child) =
            split_animation_data(child, split, duration, right_id, &child_path, ids)?;
        left.insert(name.clone(), left_child);
        right.insert(name.clone(), right_child);
    }
    Ok((Value::Object(left), Value::Object(right)))
}

fn set_handle(key: &mut Value, name: &str, dt: f64, dv: f64) -> Result<(), String> {
    if !dt.is_finite() || !dv.is_finite() {
        return Err("animation split produced a non-finite handle".into());
    }
    let mut raw = key
        .get(name)
        .filter(|raw| raw.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    // JS Math.round rounds negative half ticks towards positive infinity.
    raw["dt"] = json!((dt + 0.5).floor() as i64);
    raw["dv"] = json!(dv);
    key[name] = raw;
    Ok(())
}

fn split_channel(
    channel: &Value,
    split: i64,
    duration: i64,
    right_id: &str,
    path: &str,
    shared_ids: Option<(&str, &str)>,
) -> Result<(Value, Value), String> {
    let raw_keys = channel["keys"]
        .as_array()
        .ok_or("animation keys must be an array")?;
    if raw_keys.is_empty() {
        return Ok((channel.clone(), channel.clone()));
    }
    let mut keys: Vec<&Value> = raw_keys.iter().collect();
    let mut occupied = HashSet::new();
    let scalar = raw_keys[0]["value"].is_number();
    for key in &keys {
        let id = key["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("animation key id must be non-empty")?;
        if !occupied.insert(id.to_owned()) {
            return Err(format!("duplicate animation key id {id}"));
        }
        tick(&key["time"], "animation key time")?;
        if key
            .get("interpolation")
            .is_some_and(|mode| !matches!(mode.as_str(), Some("hold" | "linear" | "bezier")))
        {
            return Err("unsupported legacy animation interpolation".into());
        }
        if scalar {
            number(&key["value"], "animation value")?;
            if key
                .get("segmentToNext")
                .is_some_and(|mode| !matches!(mode.as_str(), Some("linear" | "step" | "bezier")))
            {
                return Err("unsupported animation segmentToNext".into());
            }
            if key.get("tangentMode").is_some_and(|mode| {
                !matches!(mode.as_str(), Some("auto" | "aligned" | "broken" | "flat"))
            }) {
                return Err("unsupported animation tangentMode".into());
            }
            for name in ["leftHandle", "rightHandle"] {
                if let Some(raw) = key.get(name) {
                    number(&raw["dt"], "animation handle dt")?;
                    number(&raw["dv"], "animation handle dv")?;
                }
            }
        } else if !(key["value"].is_string() || key["value"].is_boolean())
            || key.get("segmentToNext").is_some()
        {
            return Err("animation channel values must be consistently scalar or discrete".into());
        }
    }
    if let Some(extrapolation) = channel.get("extrapolation") {
        if !scalar
            || !extrapolation.is_object()
            || ["before", "after"]
                .iter()
                .any(|side| !matches!(extrapolation[*side].as_str(), Some("linear" | "hold")))
        {
            return Err("invalid animation extrapolation".into());
        }
    }
    keys.sort_by_key(|key| key["time"].as_i64().unwrap_or_default());
    if keys
        .windows(2)
        .any(|pair| pair[0]["time"] == pair[1]["time"])
    {
        return Err("animation key times must be unique".into());
    }
    let time = |key: &&Value| key["time"].as_i64().unwrap_or_default();
    let mut left_keys: Vec<Value> = keys
        .iter()
        .filter(|key| time(key) <= split)
        .map(|key| (*key).clone())
        .collect();
    let mut right_keys: Vec<Value> = keys
        .iter()
        .filter(|key| time(key) >= split)
        .map(|key| {
            let mut shifted = (*key).clone();
            shifted["time"] = json!(time(key) - split);
            shifted
        })
        .collect();
    if !keys.iter().any(|key| time(key) == split) {
        let before = keys.iter().rposition(|key| time(key) < split);
        let after = keys.iter().position(|key| time(key) > split);
        let seed = keys[before.or(after).unwrap_or_default()]["id"]
            .as_str()
            .unwrap_or_default();
        let (left_id, right_key_id) = if let Some((left, right)) = shared_ids {
            occupied.insert(left.to_owned());
            occupied.insert(right.to_owned());
            (left.to_owned(), right.to_owned())
        } else {
            (
                generated_id(seed, right_id, "left", path, &mut occupied),
                generated_id(seed, right_id, "right", path, &mut occupied),
            )
        };
        let mut left_boundary = json!({"id":left_id,"time":split});
        let mut right_boundary = json!({"id":right_key_id,"time":0});
        let value;
        let mut next_segment = "linear";
        if !scalar {
            value = keys[before.unwrap_or_default()]["value"].clone();
        } else if let (Some(before), Some(after)) = (before, after) {
            let a = keys[before];
            let b = keys[after];
            next_segment = segment(a);
            if next_segment == "bezier" {
                let [p0, p3, q0, q2, r0, r1, point] = bezier_cut(a, b, split)?;
                value = json!(point.y);
                // Mutate the existing neighbour, never append a duplicate left key.
                set_handle(
                    left_keys.last_mut().ok_or("missing left animation key")?,
                    "rightHandle",
                    q0.x - p0.x,
                    q0.y - p0.y,
                )?;
                set_handle(
                    &mut left_boundary,
                    "leftHandle",
                    r0.x - point.x,
                    r0.y - point.y,
                )?;
                set_handle(
                    &mut right_boundary,
                    "rightHandle",
                    r1.x - point.x,
                    r1.y - point.y,
                )?;
                set_handle(
                    right_keys
                        .first_mut()
                        .ok_or("missing right animation key")?,
                    "leftHandle",
                    q2.x - p3.x,
                    q2.y - p3.y,
                )?;
                if let Some(tangent) = a.get("tangentMode") {
                    left_boundary["tangentMode"] = tangent.clone();
                    right_boundary["tangentMode"] = tangent.clone();
                }
            } else {
                let a_value = number(&a["value"], "animation value")?;
                let b_value = number(&b["value"], "animation value")?;
                let progress = (split - time(&a)) as f64 / (time(&b) - time(&a)) as f64;
                value = json!(if next_segment == "step" {
                    a_value
                } else {
                    a_value + (b_value - a_value) * progress
                });
            }
        } else {
            let (edge, neighbor, mode) = if before.is_none() {
                (
                    keys[0],
                    keys.get(1).copied(),
                    channel["extrapolation"]["before"].as_str(),
                )
            } else {
                (
                    keys[keys.len() - 1],
                    keys.get(keys.len().saturating_sub(2))
                        .copied()
                        .filter(|_| keys.len() > 1),
                    channel["extrapolation"]["after"].as_str(),
                )
            };
            let edge_value = number(&edge["value"], "animation value")?;
            let extrapolated = if let (Some("linear"), Some(neighbor)) = (mode, neighbor) {
                edge_value
                    + (split - time(&edge)) as f64 / (time(&neighbor) - time(&edge)) as f64
                        * (number(&neighbor["value"], "animation value")? - edge_value)
            } else {
                edge_value
            };
            value = json!(extrapolated);
            if before.is_some() {
                // Extending past the last key uses the channel's extrapolation,
                // not that last key's outgoing segment or handle.
                if let Some(last) = left_keys.last_mut() {
                    last["segmentToNext"] = json!("linear");
                }
            }
        }
        if value.is_null() {
            return Err("animation boundary value is non-finite".into());
        }
        left_boundary["value"] = value.clone();
        right_boundary["value"] = value;
        if scalar {
            left_boundary["segmentToNext"] = json!("linear");
            right_boundary["segmentToNext"] = json!(next_segment);
            for boundary in [&mut left_boundary, &mut right_boundary] {
                if boundary.get("tangentMode").is_none() {
                    boundary["tangentMode"] = json!("flat");
                }
            }
            if raw_keys
                .iter()
                .any(|key| key.get("interpolation").is_some())
            {
                left_boundary["interpolation"] = json!("linear");
                right_boundary["interpolation"] = json!(if next_segment == "step" {
                    "hold"
                } else {
                    next_segment
                });
            }
        }
        left_keys.push(left_boundary);
        right_keys.insert(0, right_boundary);
        // A cut before the first scalar key needs an in-range support key for
        // the channel's `before: linear` slope; never retain a key outside the
        // left clip merely to encode that slope.
        if scalar
            && left_keys.len() == 1
            && channel["extrapolation"]["before"] == "linear"
            && keys.len() > 1
        {
            let first = keys[0];
            let next = keys[1];
            let slope = (number(&next["value"], "animation value")?
                - number(&first["value"], "animation value")?)
                / (time(&next) - time(&first)) as f64;
            let boundary_value = number(&left_keys[0]["value"], "animation boundary")?;
            let support_value = boundary_value - slope * split as f64;
            if !support_value.is_finite() {
                return Err("non-finite before extrapolation".into());
            }
            left_keys.insert(0, json!({"id":generated_id(seed,right_id,"left-support",path,&mut occupied),"time":0,"value":support_value,"segmentToNext":"linear","tangentMode":"flat"}));
        }
        if scalar
            && right_keys.len() == 1
            && channel["extrapolation"]["after"] == "linear"
            && keys.len() > 1
        {
            let edge = keys[keys.len() - 1];
            let previous = keys[keys.len() - 2];
            let edge_time = time(&edge);
            let previous_time = time(&previous);
            let slope = (number(&edge["value"], "animation value")?
                - number(&previous["value"], "animation value")?)
                / (edge_time - previous_time) as f64;
            let support_value = number(&right_keys[0]["value"], "animation boundary")? + slope;
            if !support_value.is_finite() {
                return Err("non-finite after extrapolation".into());
            }
            right_keys.push(json!({"id":generated_id(seed,right_id,"right-support",path,&mut occupied),"time":1,"value":support_value,"segmentToNext":"linear","tangentMode":"flat"}));
        }
    }
    // Subdividing a Bézier changes the neighbouring secant. Materialize any
    // visible outer linear-extrapolation region so its original slope survives.
    if scalar && keys.len() > 1 {
        let first = keys[0];
        let last = keys[keys.len() - 1];
        if channel["extrapolation"]["before"] == "linear"
            && time(&first) > 0
            && left_keys
                .first()
                .is_some_and(|key| key["time"].as_i64().unwrap_or_default() > 0)
        {
            let next = keys[1];
            let slope = (number(&next["value"], "animation value")?
                - number(&first["value"], "animation value")?)
                / (time(&next) - time(&first)) as f64;
            let value = number(&first["value"], "animation value")? - slope * time(&first) as f64;
            if !value.is_finite() {
                return Err("non-finite before extrapolation".into());
            }
            left_keys.insert(0, json!({"id":generated_id(first["id"].as_str().unwrap_or_default(),right_id,"left-edge",path,&mut occupied),"time":0,"value":value,"segmentToNext":"linear","tangentMode":"flat"}));
        }
        if channel["extrapolation"]["after"] == "linear"
            && time(&last) < duration
            && split <= time(&last)
        {
            let previous = keys[keys.len() - 2];
            let slope = (number(&last["value"], "animation value")?
                - number(&previous["value"], "animation value")?)
                / (time(&last) - time(&previous)) as f64;
            let value = number(&last["value"], "animation value")?
                + slope * (duration - time(&last)) as f64;
            if !value.is_finite() {
                return Err("non-finite after extrapolation".into());
            }
            if let Some(last_key) = right_keys.last_mut() {
                last_key["segmentToNext"] = json!("linear");
            }
            right_keys.push(json!({"id":generated_id(last["id"].as_str().unwrap_or_default(),right_id,"right-edge",path,&mut occupied),"time":duration-split,"value":value,"segmentToNext":"linear","tangentMode":"flat"}));
        }
    }
    let mut left = channel.clone();
    let mut right = channel.clone();
    left["keys"] = Value::Array(left_keys);
    right["keys"] = Value::Array(right_keys);
    Ok((left, right))
}
