//! Atomic raw-element ordinary animation editing.
//!
//! This module intentionally works on raw JSON so extensions outside the owned
//! target, base value, and selected animation channel are never reserialized.

use std::collections::HashSet;

use serde_json::{json, Map, Value};

use crate::animation_channels::{
    has_raw_channel_keys, move_raw_channel_keys, patch_raw_channel_curve, remove_raw_channel_keys,
    sample_raw_channel, upsert_raw_channel,
};
use crate::animation_descriptor::{resolve_animation_target, validate_animation_descriptor};
use crate::apply_raw_retime_update;
use crate::retime_edit::plan_raw_retime_point_upserts;

const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;
const COMMON: &[&str] = &[
    "payloadVersion",
    "sourceTrackId",
    "elementId",
    "action",
    "ripple",
];

fn object<'a>(value: &'a Value, name: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("{name} must be an object"))
}

fn exact_fields(value: &Value, name: &str, allowed: &[&str]) -> Result<(), String> {
    for key in object(value, name)?.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unknown animation edit field: {key}"));
        }
    }
    Ok(())
}

fn nonempty<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{name} must be a non-empty string"))
}

fn finite(value: &Value, name: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or_else(|| format!("{name} must be a finite number"))
}

fn signed_tick(value: &Value, name: &str) -> Result<i64, String> {
    let value = finite(value, name)?;
    if value.fract() != 0.0 || value.abs() > MAX_SAFE_TICK as f64 {
        return Err(format!("{name} must be a signed safe integer"));
    }
    Ok(value as i64)
}

fn duration(element: &Value) -> Result<i64, String> {
    signed_tick(&element["duration"], "duration").and_then(|value| {
        (value >= 0)
            .then_some(value)
            .ok_or_else(|| "duration must be a non-negative safe integer".into())
    })
}

fn bounded(element: &Value, value: &Value, name: &str) -> Result<i64, String> {
    Ok(signed_tick(value, name)?.clamp(0, duration(element)?))
}

fn channel_data<'a>(element: &'a Value, path: &str) -> Result<Option<&'a Value>, String> {
    match element.get("animations") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(animations)) => Ok(animations.get(path)),
        Some(_) => Err("animations must be an object".into()),
    }
}

fn channel_has_id(data: &Value, id: &str) -> bool {
    let has_id = |channel: &Value| {
        channel
            .get("keys")
            .and_then(Value::as_array)
            .is_some_and(|keys| keys.iter().any(|key| key["id"].as_str() == Some(id)))
    };
    if data.get("keys").is_some() {
        has_id(data)
    } else {
        data.as_object().is_some_and(|map| map.values().any(has_id))
    }
}

fn write_channel(element: &mut Value, path: &str, data: Option<Value>) -> Result<(), String> {
    let root = object(element, "animation element")?;
    if !root.contains_key("animations") && data.is_none() {
        return Ok(());
    }
    let animations = element
        .as_object_mut()
        .ok_or("animation element must be an object")?
        .entry("animations")
        .or_insert_with(|| json!({}));
    let map = animations
        .as_object_mut()
        .ok_or("animations must be an object")?;
    if let Some(data) = data {
        map.insert(path.to_owned(), data);
    } else {
        map.remove(path);
    }
    if map.is_empty() {
        element
            .as_object_mut()
            .ok_or("animation element must be an object")?
            .remove("animations");
    }
    Ok(())
}

fn movement_owns_path(element: &Value, path: &str) -> Result<bool, String> {
    let Some(movements) = element.get("movements") else {
        return Ok(false);
    };
    for movement in movements.as_array().ok_or("movements must be an array")? {
        let range = object(movement, "movement")?;
        if range
            .get("channels")
            .is_some_and(|channels| !channels.is_object())
        {
            return Err("movement channels must be an object".into());
        }
        if range
            .get("channels")
            .and_then(Value::as_object)
            .is_some_and(|channels| channels.contains_key(path))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn validate_value(value: &Value) -> Result<(), String> {
    if value.is_number() {
        finite(value, "value")?;
    }
    if value.is_number() || value.is_boolean() || value.is_string() {
        Ok(())
    } else {
        Err("value must be a native finite number, boolean, or string".into())
    }
}

fn validate_descriptor(path: &Value, descriptor: &Value) -> Result<(), String> {
    let path = nonempty(path, "propertyPath")?;
    if path == "retime.speed" {
        return Err("retime.speed requires a dedicated speed edit".into());
    }
    validate_animation_descriptor(path, descriptor)
}

fn validate_curve_patch(value: &Value) -> Result<(), String> {
    let patch = object(value, "patch")?;
    if patch.is_empty() {
        return Err("patch must not be empty".into());
    }
    for (key, value) in patch {
        match key.as_str() {
            "leftHandle" | "rightHandle" if value.is_null() => {}
            "leftHandle" | "rightHandle" => {
                exact_fields(value, "handle", &["dt", "dv"])?;
                let dt = signed_tick(&value["dt"], "handle dt")?;
                finite(&value["dv"], "handle dv")?;
                if (key == "leftHandle" && dt > 0) || (key == "rightHandle" && dt < 0) {
                    return Err("handle dt has the wrong direction".into());
                }
            }
            "segmentToNext" if matches!(value.as_str(), Some("step" | "linear" | "bezier")) => {}
            "tangentMode"
                if matches!(value.as_str(), Some("auto" | "aligned" | "broken" | "flat")) => {}
            _ => return Err(format!("invalid curve patch field: {key}")),
        }
    }
    Ok(())
}

/// Validate the strict portable raw animation-edit payload without resolving an element.
pub fn validate_raw_animation_edit(payload: &Value) -> Result<(), String> {
    crate::assert_no_pixel_payload(payload).map_err(|error| error.to_string())?;
    let raw = object(payload, "animation edit payload")?;
    if payload["payloadVersion"].as_u64() != Some(1) {
        return Err("payloadVersion must be 1".into());
    }
    nonempty(&payload["sourceTrackId"], "sourceTrackId")?;
    nonempty(&payload["elementId"], "elementId")?;
    let action = nonempty(&payload["action"], "action")?;
    if let Some(ripple) = raw.get("ripple") {
        if !matches!(ripple.as_str(), Some("close" | "leave")) {
            return Err("ripple must be close or leave".into());
        }
    }
    let extra: &[&str] = match action {
        "upsert" => &[
            "propertyPath",
            "descriptor",
            "time",
            "value",
            "keyframeId",
            "interpolation",
        ],
        "remove-keys" => &[
            "propertyPath",
            "descriptor",
            "keyframeIds",
            "sampleTime",
            "emptyChannelPolicy",
        ],
        "move-keys" => &["propertyPath", "descriptor", "moves"],
        "curve" => &[
            "propertyPath",
            "descriptor",
            "componentKey",
            "keyframeId",
            "patch",
        ],
        "property-value" => &[
            "propertyPath",
            "descriptor",
            "capturedTime",
            "value",
            "keyframeId",
        ],
        "clear-path" => &["propertyPath", "descriptor", "baseValue"],
        "paste" => &["items"],
        _ => return Err("unknown animation edit action".into()),
    };
    for key in raw.keys() {
        if !COMMON.contains(&key.as_str()) && !extra.contains(&key.as_str()) {
            return Err(format!("unknown animation edit field: {key}"));
        }
    }
    match action {
        "upsert" | "property-value" => {
            validate_descriptor(&payload["propertyPath"], &payload["descriptor"])?;
            let time_key = if action == "property-value" {
                "capturedTime"
            } else {
                "time"
            };
            signed_tick(&payload[time_key], time_key)?;
            validate_value(&payload["value"])?;
            nonempty(&payload["keyframeId"], "keyframeId")?;
            if action == "upsert" {
                if let Some(value) = raw.get("interpolation") {
                    if !matches!(value.as_str(), Some("linear" | "hold" | "bezier")) {
                        return Err("invalid interpolation".into());
                    }
                }
            }
        }
        "remove-keys" => {
            validate_descriptor(&payload["propertyPath"], &payload["descriptor"])?;
            signed_tick(&payload["sampleTime"], "sampleTime")?;
            if !matches!(
                payload["emptyChannelPolicy"].as_str(),
                Some("keep-base" | "sample-base")
            ) {
                return Err("invalid emptyChannelPolicy".into());
            }
            let ids = payload["keyframeIds"]
                .as_array()
                .filter(|ids| !ids.is_empty())
                .ok_or("keyframeIds must be a non-empty array")?;
            let mut seen = HashSet::new();
            for id in ids {
                let id = nonempty(id, "keyframeId")?;
                if !seen.insert(id) {
                    return Err(format!("duplicate keyframeId {id}"));
                }
            }
        }
        "move-keys" => {
            validate_descriptor(&payload["propertyPath"], &payload["descriptor"])?;
            let moves = payload["moves"]
                .as_array()
                .filter(|moves| !moves.is_empty())
                .ok_or("moves must be a non-empty array")?;
            let mut seen = HashSet::new();
            for movement in moves {
                exact_fields(movement, "move", &["keyframeId", "time"])?;
                let id = nonempty(&movement["keyframeId"], "keyframeId")?;
                if !seen.insert(id) {
                    return Err(format!("duplicate keyframeId {id}"));
                }
                signed_tick(&movement["time"], "time")?;
            }
        }
        "curve" => {
            validate_descriptor(&payload["propertyPath"], &payload["descriptor"])?;
            nonempty(&payload["componentKey"], "componentKey")?;
            nonempty(&payload["keyframeId"], "keyframeId")?;
            validate_curve_patch(&payload["patch"])?;
        }
        "clear-path" => {
            validate_descriptor(&payload["propertyPath"], &payload["descriptor"])?;
            if let Some(base) = raw.get("baseValue") {
                validate_value(base)?;
            }
        }
        "paste" => {
            let items = payload["items"]
                .as_array()
                .filter(|items| !items.is_empty())
                .ok_or("items must be a non-empty array")?;
            for item in items {
                let raw = object(item, "paste item")?;
                let speed = item["propertyPath"].as_str() == Some("retime.speed");
                let allowed: &[&str] = if speed {
                    &[
                        "propertyPath",
                        "keyframeId",
                        "time",
                        "value",
                        "interpolation",
                        "sourceTime",
                        "curvePatches",
                    ]
                } else {
                    &[
                        "propertyPath",
                        "descriptor",
                        "keyframeId",
                        "time",
                        "value",
                        "interpolation",
                        "curvePatches",
                    ]
                };
                for key in raw.keys() {
                    if !allowed.contains(&key.as_str()) {
                        return Err(format!("unknown paste item field: {key}"));
                    }
                }
                nonempty(&item["keyframeId"], "keyframeId")?;
                signed_tick(&item["time"], "time")?;
                validate_value(&item["value"])?;
                if let Some(value) = raw.get("interpolation") {
                    if !matches!(value.as_str(), Some("linear" | "hold" | "bezier")) {
                        return Err("invalid interpolation".into());
                    }
                }
                if speed {
                    if let Some(source) = raw.get("sourceTime") {
                        signed_tick(source, "sourceTime")?;
                    }
                } else {
                    validate_descriptor(&item["propertyPath"], &item["descriptor"])?;
                }
                if speed {
                    finite(&item["value"], "speed value")?;
                }
                if let Some(patches) = item.get("curvePatches") {
                    for patch in patches.as_array().ok_or("curvePatches must be an array")? {
                        exact_fields(patch, "curve patch", &["componentKey", "patch"])?;
                        nonempty(&patch["componentKey"], "componentKey")?;
                        if speed && patch["componentKey"].as_str() != Some("value") {
                            return Err("speed curve component must be value".into());
                        }
                        validate_curve_patch(&patch["patch"])?;
                    }
                }
            }
        }
        _ => return Err("unknown animation edit action".into()),
    }
    Ok(())
}

fn apply_upsert(
    mut draft: Value,
    path: &str,
    descriptor: &Value,
    time: &Value,
    value: &Value,
    id: &str,
    interpolation: Option<&str>,
    movement_guard: bool,
) -> Result<Value, String> {
    if movement_guard && movement_owns_path(&draft, path)? {
        return Err("movement owns this animation property".into());
    }
    let target = resolve_animation_target(&draft, path, descriptor)?;
    let next = upsert_raw_channel(
        channel_data(&draft, path)?,
        &target,
        bounded(&draft, time, "time")?,
        value,
        id,
        interpolation,
    )?;
    write_channel(&mut draft, path, Some(next))?;
    Ok(draft)
}

fn persisted_component_id<'a>(data: &'a Value, component: &str, time: i64) -> Option<&'a str> {
    let channel = if data.get("keys").is_some() {
        (component == "value").then_some(data)
    } else {
        data.get(component)
    }?;
    channel["keys"]
        .as_array()?
        .iter()
        .find(|key| signed_tick(&key["time"], "key time").ok() == Some(time))?["id"]
        .as_str()
}

fn apply_paste_ordinary(mut draft: Value, item: &Value) -> Result<Value, String> {
    let path = nonempty(&item["propertyPath"], "propertyPath")?;
    draft = apply_upsert(
        draft,
        path,
        &item["descriptor"],
        &item["time"],
        &item["value"],
        nonempty(&item["keyframeId"], "keyframeId")?,
        item.get("interpolation").and_then(Value::as_str),
        false,
    )?;
    let Some(patches) = item.get("curvePatches") else {
        return Ok(draft);
    };
    let target = resolve_animation_target(&draft, path, &item["descriptor"])?;
    let time = bounded(&draft, &item["time"], "time")?;
    let mut data = channel_data(&draft, path)?
        .ok_or("pasted animation channel is missing")?
        .clone();
    for patch in patches.as_array().ok_or("curvePatches must be an array")? {
        let component = nonempty(&patch["componentKey"], "componentKey")?;
        if !target.component_keys().contains(&component) {
            return Err("curve component does not belong to target".into());
        }
        let id = persisted_component_id(&data, component, time)
            .ok_or("pasted animation keyframe is missing")?
            .to_owned();
        data = patch_raw_channel_curve(&data, component, &id, &patch["patch"])?;
    }
    write_channel(&mut draft, path, Some(data))?;
    Ok(draft)
}

/// Apply one ordinary-animation action against an original raw element.
pub(crate) fn apply_raw_animation_edit(
    original: &Value,
    payload: &Value,
    operation_id: &str,
) -> Result<Value, String> {
    validate_raw_animation_edit(payload)?;
    let _ = object(original, "animation element")?;
    if original["id"] != payload["elementId"] {
        return Err("animation elementId does not match target element".into());
    }
    let action = nonempty(&payload["action"], "action")?;
    match action {
        "upsert" => apply_upsert(
            original.clone(),
            nonempty(&payload["propertyPath"], "propertyPath")?,
            &payload["descriptor"],
            &payload["time"],
            &payload["value"],
            nonempty(&payload["keyframeId"], "keyframeId")?,
            payload.get("interpolation").and_then(Value::as_str),
            true,
        ),
        "property-value" => {
            let path = nonempty(&payload["propertyPath"], "propertyPath")?;
            let target = resolve_animation_target(original, path, &payload["descriptor"])?;
            let captured = signed_tick(&payload["capturedTime"], "capturedTime")?;
            let start = signed_tick(&original["startTime"], "startTime")?;
            let local = captured
                .checked_sub(start)
                .filter(|time| (-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(time))
                .ok_or("captured local time exceeds safe integer range")?;
            let original_duration = duration(original)?;
            if channel_data(original, path)?.is_some_and(has_raw_channel_keys)
                && (0..=original_duration).contains(&local)
            {
                if movement_owns_path(original, path)? {
                    return Err("movement owns this animation property".into());
                }
                apply_upsert(
                    original.clone(),
                    path,
                    &payload["descriptor"],
                    &json!(local),
                    &payload["value"],
                    nonempty(&payload["keyframeId"], "keyframeId")?,
                    // Retain the segment already stored for this key; a new key
                    // falls back to the scalar default (linear) inside the
                    // upsert. Forcing the default here would silently reset an
                    // existing hold/bezier segment on every value write.
                    None,
                    false,
                )
            } else {
                let mut draft = original.clone();
                target.write_base(&mut draft, &payload["value"])?;
                Ok(draft)
            }
        }
        "remove-keys" => {
            let path = nonempty(&payload["propertyPath"], "propertyPath")?;
            let target = resolve_animation_target(original, path, &payload["descriptor"])?;
            let data = channel_data(original, path)?.ok_or("animation property has no keys")?;
            let ids: Vec<String> = payload["keyframeIds"]
                .as_array()
                .ok_or("keyframeIds must be an array")?
                .iter()
                .map(|id| nonempty(id, "keyframeId").map(str::to_owned))
                .collect::<Result<_, _>>()?;
            if !ids.iter().any(|id| channel_has_id(data, id)) {
                return Err("requested animation keyframes are missing".into());
            }
            let base = target.base_value(original)?;
            let sampled = sample_raw_channel(
                Some(data),
                &target,
                &base,
                bounded(original, &payload["sampleTime"], "sampleTime")?,
            )?;
            let next = remove_raw_channel_keys(data, &ids)?;
            let mut draft = original.clone();
            write_channel(&mut draft, path, next.clone())?;
            if next.as_ref().is_none_or(|data| !has_raw_channel_keys(data))
                && payload["emptyChannelPolicy"].as_str() == Some("sample-base")
            {
                target.write_base(&mut draft, &sampled)?;
            }
            Ok(draft)
        }
        "move-keys" => {
            let path = nonempty(&payload["propertyPath"], "propertyPath")?;
            let _ = resolve_animation_target(original, path, &payload["descriptor"])?;
            let data = channel_data(original, path)?.ok_or("animation property has no keys")?;
            let moves: Vec<(String, i64)> = payload["moves"]
                .as_array()
                .ok_or("moves must be an array")?
                .iter()
                .map(|item| {
                    Ok((
                        nonempty(&item["keyframeId"], "keyframeId")?.to_owned(),
                        bounded(original, &item["time"], "time")?,
                    ))
                })
                .collect::<Result<_, String>>()?;
            if moves.iter().any(|(id, _)| !channel_has_id(data, id)) {
                return Err("requested animation keyframe is missing".into());
            }
            let next = move_raw_channel_keys(data, &moves, false)?;
            let mut draft = original.clone();
            write_channel(&mut draft, path, Some(next))?;
            Ok(draft)
        }
        "curve" => {
            let path = nonempty(&payload["propertyPath"], "propertyPath")?;
            let target = resolve_animation_target(original, path, &payload["descriptor"])?;
            let component = nonempty(&payload["componentKey"], "componentKey")?;
            if !target.component_keys().contains(&component) {
                return Err("curve component does not belong to target".into());
            }
            let data = channel_data(original, path)?.ok_or("animation property has no keys")?;
            let id = nonempty(&payload["keyframeId"], "keyframeId")?;
            let component_data = if data.get("keys").is_some() {
                (component == "value").then_some(data)
            } else {
                data.get(component)
            };
            if !component_data.is_some_and(|channel| channel_has_id(channel, id)) {
                return Err("requested animation component keyframe is missing".into());
            }
            let next = patch_raw_channel_curve(data, component, id, &payload["patch"])?;
            let mut draft = original.clone();
            write_channel(&mut draft, path, Some(next))?;
            Ok(draft)
        }
        "clear-path" => {
            let path = nonempty(&payload["propertyPath"], "propertyPath")?;
            let target = resolve_animation_target(original, path, &payload["descriptor"])?;
            let _ = channel_data(original, path)?;
            let mut draft = original.clone();
            if let Some(base) = payload.get("baseValue") {
                target.write_base(&mut draft, base)?;
            }
            write_channel(&mut draft, path, None)?;
            Ok(draft)
        }
        "paste" => {
            let items = payload["items"]
                .as_array()
                .ok_or("items must be an array")?;
            let speed: Vec<Value> = items
                .iter()
                .filter(|item| item["propertyPath"].as_str() == Some("retime.speed"))
                .map(|item| {
                    let mut upsert = object(item, "paste item")?.clone();
                    upsert.remove("propertyPath");
                    upsert.insert(
                        "time".into(),
                        json!(bounded(original, &item["time"], "time")?),
                    );
                    Ok(Value::Object(upsert))
                })
                .collect::<Result<_, String>>()?;
            let desired = if speed.is_empty()
                || !matches!(original["type"].as_str(), Some("video" | "audio"))
            {
                None
            } else {
                Some(plan_raw_retime_point_upserts(original, &speed)?)
            };
            let mut draft = original.clone();
            for item in items
                .iter()
                .filter(|item| item["propertyPath"].as_str() != Some("retime.speed"))
            {
                draft = apply_paste_ordinary(draft, item)?;
            }
            if let Some(desired) = desired {
                apply_raw_retime_update(
                    &draft,
                    Some(&desired),
                    &format!("{operation_id}:animation-paste"),
                )
                .map_err(|error| error.to_string())
            } else {
                Ok(draft)
            }
        }
        _ => Err("unknown animation edit action".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn original() -> Value {
        json!({"id":"e","type":"graphic","definitionId":"fixture","startTime":100,"duration":100,"params":{"gain":0.2,"future":{"values":[1,2]}},"opaque":{"raw":[true,7]}})
    }

    fn descriptor(spec: Value) -> Value {
        let codec = match spec["type"].as_str().unwrap() {
            "number" => "scalar-number-v1",
            "boolean" => "discrete-boolean-v1",
            "color" => "linear-rgba-v1",
            _ => "discrete-string-v1",
        };
        json!({"version":1,"target":{"kind":"graphic-param","elementType":"graphic","paramKey":"gain","definitionId":"fixture"},"codec":codec,"value":spec})
    }

    fn number() -> Value {
        descriptor(json!({"type":"number","defaultValue":0,"step":0.1,"min":0,"max":1}))
    }

    fn command(action: &str, extra: Value) -> Value {
        let mut payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"e","action":action,"propertyPath":"params.gain","descriptor":number()});
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        payload
    }

    fn apply(element: &Value, action: &str, extra: Value) -> Value {
        apply_raw_animation_edit(element, &command(action, extra), "stable-operation").unwrap()
    }

    fn animated() -> Value {
        let mut value = original();
        value["animations"] = json!({"params.gain":{"tag":{"keep":true},"keys":[{"id":"a","time":0,"value":0,"segmentToNext":"linear","tangentMode":"flat"},{"id":"b","time":100,"value":1,"segmentToNext":"linear","tangentMode":"flat"}]},"future.path":{"empty":true}});
        value
    }

    #[test]
    fn scalar_upsert_clamps_and_preserves_full_raw_element() {
        let actual = apply(
            &original(),
            "upsert",
            json!({"time":200,"value":0.36,"keyframeId":"host"}),
        );
        assert_eq!(
            actual,
            json!({"id":"e","type":"graphic","definitionId":"fixture","startTime":100,"duration":100,"params":{"gain":0.2,"future":{"values":[1,2]}},"opaque":{"raw":[true,7]},"animations":{"params.gain":{"keys":[{"id":"host","time":100,"value":0.4,"segmentToNext":"linear","tangentMode":"flat"}]}}})
        );
    }

    #[test]
    fn discrete_boolean_and_string_are_native_values() {
        for (spec, value) in [
            (json!({"type":"boolean","defaultValue":false}), json!(true)),
            (
                json!({"type":"select","defaultValue":"a","options":["a","b"]}),
                json!("b"),
            ),
        ] {
            let mut input = command(
                "upsert",
                json!({"time":-50,"value":value,"keyframeId":"native"}),
            );
            input["descriptor"] = descriptor(spec);
            let actual = apply_raw_animation_edit(&original(), &input, "operation").unwrap();
            assert_eq!(
                actual["animations"],
                json!({"params.gain":{"keys":[{"id":"native","time":0,"value":value}]}})
            );
            assert_eq!(
                actual["params"],
                json!({"gain":0.2,"future":{"values":[1,2]}})
            );
        }
    }

    #[test]
    fn color_upsert_has_four_explicit_independent_channels() {
        let mut input = command(
            "upsert",
            json!({"time":8,"value":"#ffffff","keyframeId":"color"}),
        );
        input["descriptor"] = descriptor(json!({"type":"color","defaultValue":"#000000"}));
        let actual = apply_raw_animation_edit(&original(), &input, "operation").unwrap();
        assert_eq!(
            actual["animations"]["params.gain"],
            json!({"r":{"keys":[{"id":"color","time":8,"value":1.0,"segmentToNext":"linear","tangentMode":"flat"}]},"g":{"keys":[{"id":"color","time":8,"value":1.0,"segmentToNext":"linear","tangentMode":"flat"}]},"b":{"keys":[{"id":"color","time":8,"value":1.0,"segmentToNext":"linear","tangentMode":"flat"}]},"a":{"keys":[{"id":"color","time":8,"value":1.0,"segmentToNext":"linear","tangentMode":"flat"}]}})
        );
    }

    #[test]
    fn existing_time_identity_survives_requested_new_id() {
        let actual = apply(
            &animated(),
            "upsert",
            json!({"time":0,"value":0.7,"keyframeId":"unused"}),
        );
        assert_eq!(
            actual["animations"],
            json!({"params.gain":{"tag":{"keep":true},"keys":[{"id":"a","time":0,"value":0.7,"segmentToNext":"linear","tangentMode":"flat"},{"id":"b","time":100,"value":1,"segmentToNext":"linear","tangentMode":"flat"}]},"future.path":{"empty":true}})
        );
    }

    #[test]
    fn removal_samples_original_once_and_distinguishes_keep_base() {
        for (policy, expected) in [("sample-base", json!(0.5)), ("keep-base", json!(0.2))] {
            let actual = apply(
                &animated(),
                "remove-keys",
                json!({"keyframeIds":["a","b"],"sampleTime":50,"emptyChannelPolicy":policy}),
            );
            let mut expected_element = original();
            expected_element["params"]["gain"] = expected;
            expected_element["animations"] = json!({"future.path":{"empty":true}});
            assert_eq!(actual, expected_element);
        }
        let partial = apply(
            &animated(),
            "remove-keys",
            json!({"keyframeIds":["a"],"sampleTime":50,"emptyChannelPolicy":"sample-base"}),
        );
        assert_eq!(partial["params"]["gain"], json!(0.2));
        assert_eq!(
            partial["animations"]["params.gain"],
            json!({"tag":{"keep":true},"keys":[{"id":"b","time":100,"value":1,"segmentToNext":"linear","tangentMode":"flat"}]})
        );
    }

    #[test]
    fn simultaneous_moves_allow_swaps_and_preserve_identity() {
        let actual = apply(
            &animated(),
            "move-keys",
            json!({"moves":[{"keyframeId":"a","time":100},{"keyframeId":"b","time":0}]}),
        );
        assert_eq!(
            actual["animations"]["params.gain"],
            json!({"tag":{"keep":true},"keys":[{"id":"b","time":0,"value":1,"segmentToNext":"linear","tangentMode":"flat"},{"id":"a","time":100,"value":0,"segmentToNext":"linear","tangentMode":"flat"}]})
        );
        assert_eq!(
            actual["params"],
            json!({"gain":0.2,"future":{"values":[1,2]}})
        );
    }

    #[test]
    fn curve_explicit_null_clears_handle_without_erasing_extensions() {
        let mut value = animated();
        value["animations"]["params.gain"]["keys"][0]["rightHandle"] =
            json!({"dt":20,"dv":0.2,"opaque":7});
        value["animations"]["params.gain"]["keys"][0]["tag"] = json!("kept");
        let actual = apply(
            &value,
            "curve",
            json!({"componentKey":"value","keyframeId":"a","patch":{"rightHandle":null,"segmentToNext":"bezier","tangentMode":"broken"}}),
        );
        assert_eq!(
            actual["animations"]["params.gain"]["keys"][0],
            json!({"id":"a","time":0,"value":0,"segmentToNext":"bezier","tangentMode":"broken","tag":"kept"})
        );
        assert_eq!(actual["animations"]["future.path"], json!({"empty":true}));
    }

    #[test]
    fn property_value_uses_absolute_captured_time_and_original_range() {
        let no_channel = apply(
            &original(),
            "property-value",
            json!({"capturedTime":150,"value":0.8,"keyframeId":"new"}),
        );
        let mut expected = original();
        expected["params"]["gain"] = json!(0.8);
        assert_eq!(no_channel, expected);
        let outside = apply(
            &animated(),
            "property-value",
            json!({"capturedTime":99,"value":0.8,"keyframeId":"new"}),
        );
        assert_eq!(outside["params"]["gain"], json!(0.8));
        assert_eq!(outside["animations"], animated()["animations"]);
        let inside = apply(
            &animated(),
            "property-value",
            json!({"capturedTime":150,"value":0.8,"keyframeId":"new"}),
        );
        assert_eq!(inside["params"]["gain"], json!(0.2));
        assert_eq!(
            inside["animations"]["params.gain"]["keys"][1],
            json!({"id":"new","time":50,"value":0.8,"segmentToNext":"linear","tangentMode":"flat"})
        );
    }

    #[test]
    fn property_value_retains_existing_segment_and_new_keys_stay_linear() {
        let mut value = animated();
        value["animations"]["params.gain"]["keys"][0]["segmentToNext"] = json!("bezier");
        value["animations"]["params.gain"]["keys"][0]["tangentMode"] = json!("aligned");
        value["animations"]["params.gain"]["keys"][1]["segmentToNext"] = json!("step");
        let smooth = apply(
            &value,
            "property-value",
            json!({"capturedTime":100,"value":0.6,"keyframeId":"a"}),
        );
        assert_eq!(
            smooth["animations"]["params.gain"]["keys"][0],
            json!({"id":"a","time":0,"value":0.6,"segmentToNext":"bezier","tangentMode":"aligned"})
        );
        let held = apply(
            &value,
            "property-value",
            json!({"capturedTime":200,"value":0.5,"keyframeId":"b"}),
        );
        assert_eq!(
            held["animations"]["params.gain"]["keys"][1]["segmentToNext"],
            json!("step")
        );
        let inserted = apply(
            &value,
            "property-value",
            json!({"capturedTime":150,"value":0.9,"keyframeId":"new"}),
        );
        let keys = inserted["animations"]["params.gain"]["keys"]
            .as_array()
            .expect("keys");
        let key = keys
            .iter()
            .find(|key| key["id"] == json!("new"))
            .expect("inserted key");
        assert_eq!(key["time"], json!(50));
        assert_eq!(key["segmentToNext"], json!("linear"));
        assert_eq!(key["tangentMode"], json!("flat"));
    }

    #[test]
    fn clear_path_preserves_other_channels_and_optionally_writes_explicit_base() {
        let clear = apply(&animated(), "clear-path", json!({}));
        let mut expected = original();
        expected["animations"] = json!({"future.path":{"empty":true}});
        assert_eq!(clear, expected);
        let replaced = apply(&animated(), "clear-path", json!({"baseValue":0.36}));
        expected["params"]["gain"] = json!(0.4);
        assert_eq!(replaced, expected);
    }

    #[test]
    fn movement_ownership_rejects_upsert_and_animated_property_only() {
        let mut value = animated();
        value["movements"] = json!([{"id":"range","channels":{"params.gain":[]},"opaque":5}]);
        assert!(apply_raw_animation_edit(
            &value,
            &command("upsert", json!({"time":0,"value":0.4,"keyframeId":"new"})),
            "op"
        )
        .is_err());
        assert!(apply_raw_animation_edit(
            &value,
            &command(
                "property-value",
                json!({"capturedTime":150,"value":0.4,"keyframeId":"new"})
            ),
            "op"
        )
        .is_err());
        let outside = apply(
            &value,
            "property-value",
            json!({"capturedTime":99,"value":0.4,"keyframeId":"new"}),
        );
        assert_eq!(outside["params"]["gain"], json!(0.4));
        assert_eq!(
            outside["movements"],
            json!([{"id":"range","channels":{"params.gain":[]},"opaque":5}])
        );
    }

    #[test]
    fn ordinary_paste_patches_persisted_same_time_identity() {
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"e","action":"paste","items":[{"propertyPath":"params.gain","descriptor":number(),"keyframeId":"new","time":0,"value":0.4,"curvePatches":[{"componentKey":"value","patch":{"segmentToNext":"step","rightHandle":null}}]}]});
        let actual = apply_raw_animation_edit(&animated(), &payload, "operation").unwrap();
        assert_eq!(
            actual["animations"]["params.gain"]["keys"][0],
            json!({"id":"a","time":0,"value":0.4,"segmentToNext":"step","tangentMode":"flat"})
        );
        assert_eq!(
            actual["params"],
            json!({"gain":0.2,"future":{"values":[1,2]}})
        );
    }

    #[test]
    fn mixed_paste_finalizes_once_preserving_ordinary_keys_and_extensions() {
        let value = json!({"id":"e","type":"video","startTime":0,"duration":200,"trimStart":0,"trimEnd":0,"sourceDuration":200,"params":{"plugin.value":0},"retime":{"rate":1,"maintainPitch":false,"opaque":7},"opaque":{"keep":[1,2]}});
        let descriptor = json!({"version":1,"target":{"kind":"element-param","elementType":"video","paramKey":"plugin.value"},"codec":"scalar-number-v1","value":{"type":"number","defaultValue":0,"step":1}});
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"e","action":"paste","items":[{"propertyPath":"plugin.value","descriptor":descriptor,"time":150,"value":8,"keyframeId":"ordinary"},{"propertyPath":"retime.speed","time":0,"value":5,"keyframeId":"speed","interpolation":"hold"},{"propertyPath":"retime.speed","time":0,"value":1,"keyframeId":"speed","interpolation":"hold"}]});
        let actual = apply_raw_animation_edit(&value, &payload, "stable-operation").unwrap();
        assert_eq!(actual["duration"], json!(200));
        assert_eq!(
            actual["animations"]["plugin.value"]["keys"],
            json!([{"id":"ordinary","time":150,"value":8.0,"segmentToNext":"linear","tangentMode":"flat"}])
        );
        assert_eq!(actual["retime"]["maintainPitch"], json!(false));
        assert_eq!(actual["retime"]["opaque"], json!(7));
        assert_eq!(actual["opaque"], json!({"keep":[1,2]}));
        assert_eq!(
            actual["retime"]["points"],
            json!([{"id":"speed","sourceTime":0,"rate":1.0,"segmentToNext":"step","tangentMode":"auto"}])
        );
    }

    #[test]
    fn malformed_missing_and_unsafe_edits_reject_atomically() {
        let value = animated();
        let before = value.clone();
        let mut bad_descriptor =
            command("upsert", json!({"time":0,"value":0.4,"keyframeId":"new"}));
        bad_descriptor["descriptor"]["target"]["pixels"] = json!([]);
        let mut bad_move = command(
            "move-keys",
            json!({"moves":[{"keyframeId":"a","time":5,"pixels":3}]}),
        );
        let mut bad_ripple = command("clear-path", json!({}));
        bad_ripple["ripple"] = json!("push");
        for payload in [
            bad_descriptor,
            bad_move.take(),
            bad_ripple,
            command(
                "upsert",
                json!({"time":9007199254740992_i64,"value":0.4,"keyframeId":"new"}),
            ),
            command(
                "upsert",
                json!({"time":i64::MIN,"value":0.4,"keyframeId":"new"}),
            ),
            command(
                "remove-keys",
                json!({"keyframeIds":["missing"],"sampleTime":0,"emptyChannelPolicy":"sample-base"}),
            ),
            command(
                "curve",
                json!({"componentKey":"value","keyframeId":"missing","patch":{"tangentMode":"flat"}}),
            ),
            command(
                "move-keys",
                json!({"moves":[{"keyframeId":"a","time":1},{"keyframeId":"a","time":2}]}),
            ),
        ] {
            assert!(apply_raw_animation_edit(&value, &payload, "operation").is_err());
            assert_eq!(value, before);
        }
        let mut malformed = value.clone();
        malformed["animations"]["params.gain"]["keys"] = json!(7);
        assert!(apply_raw_animation_edit(
            &malformed,
            &command("upsert", json!({"time":0,"value":0.4,"keyframeId":"new"})),
            "operation"
        )
        .is_err());
        assert_eq!(malformed["animations"]["params.gain"]["keys"], json!(7));
    }

    #[test]
    fn strict_nested_curve_and_paste_reject_runtime_fields() {
        for patch in [
            json!({"leftHandle":{"dt":-1,"dv":0,"pixels":1}}),
            json!({"rightHandle":{"dt":1.5,"dv":0}}),
            json!({"tangentMode":"linked"}),
            json!({"leftHandle":{"dt":1,"dv":0}}),
        ] {
            assert!(validate_raw_animation_edit(&command(
                "curve",
                json!({"componentKey":"value","keyframeId":"a","patch":patch})
            ))
            .is_err());
        }
        let mut input = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"e","action":"paste","items":[{"propertyPath":"retime.speed","keyframeId":"s","time":0,"value":1,"curvePatches":[{"componentKey":"value","patch":{"segmentToNext":"linear"},"runtime":5}]}]});
        assert!(validate_raw_animation_edit(&input).is_err());
        input["items"][0]["curvePatches"][0]
            .as_object_mut()
            .unwrap()
            .remove("runtime");
        assert!(validate_raw_animation_edit(&input).is_ok());
        input["ripple"] = json!("close");
        assert!(validate_raw_animation_edit(&input).is_ok());
    }
}

#[cfg(test)]
mod additional_raw_oracles {
    use super::*;

    fn color_descriptor() -> Value {
        json!({"version":1,"target":{"kind":"graphic-param","elementType":"graphic","paramKey":"color","definitionId":"fixture"},"codec":"linear-rgba-v1","value":{"type":"color","defaultValue":"#000000"}})
    }

    #[test]
    fn sparse_color_last_removal_samples_original_base_not_remaining_component() {
        let original = json!({"id":"e","type":"graphic","definitionId":"fixture","startTime":0,"duration":100,"params":{"color":"#112233"},"animations":{"params.color":{"r":{"keys":[{"id":"r","time":0,"value":1,"segmentToNext":"linear"}]},"g":{"keys":[{"id":"g","time":0,"value":1,"segmentToNext":"linear"}]},"opaque":{"keep":[1,2]}},"future.path":{"keys":[],"extension":true}}});
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"e","action":"remove-keys","propertyPath":"params.color","descriptor":color_descriptor(),"keyframeIds":["r","g"],"sampleTime":25,"emptyChannelPolicy":"sample-base"});
        let actual = apply_raw_animation_edit(&original, &payload, "operation").unwrap();
        assert_eq!(
            actual,
            json!({"id":"e","type":"graphic","definitionId":"fixture","startTime":0,"duration":100,"params":{"color":"#112233"},"animations":{"future.path":{"keys":[],"extension":true}}})
        );
    }

    #[test]
    fn color_curve_only_changes_named_component_and_rejects_other_component_id() {
        let original = json!({"id":"e","type":"graphic","definitionId":"fixture","duration":100,"params":{"color":"#000000"},"animations":{"params.color":{"r":{"keys":[{"id":"red","time":0,"value":0,"segmentToNext":"linear"}]},"g":{"keys":[{"id":"green","time":0,"value":0,"segmentToNext":"linear"}]},"opaque":{"future":9}}}});
        let mut payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"e","action":"curve","propertyPath":"params.color","descriptor":color_descriptor(),"componentKey":"r","keyframeId":"red","patch":{"segmentToNext":"step"}});
        let actual = apply_raw_animation_edit(&original, &payload, "operation").unwrap();
        assert_eq!(
            actual["animations"]["params.color"]["r"]["keys"][0]["segmentToNext"],
            json!("step")
        );
        assert_eq!(
            actual["animations"]["params.color"]["g"],
            json!({"keys":[{"id":"green","time":0,"value":0,"segmentToNext":"linear"}]})
        );
        assert_eq!(
            actual["animations"]["params.color"]["opaque"],
            json!({"future":9})
        );
        payload["keyframeId"] = json!("green");
        assert!(apply_raw_animation_edit(&original, &payload, "operation").is_err());
    }

    #[test]
    fn integral_float_raw_ticks_remain_untouched_and_new_ticks_are_integer() {
        let original = json!({"id":"e","type":"graphic","definitionId":"fixture","duration":100.0,"startTime":20.0,"params":{"gain":0}});
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"e","action":"upsert","propertyPath":"params.gain","descriptor":{"version":1,"target":{"kind":"graphic-param","elementType":"graphic","paramKey":"gain","definitionId":"fixture"},"codec":"scalar-number-v1","value":{"type":"number","defaultValue":0,"step":1}},"keyframeId":"new","time":50.0,"value":4});
        let actual = apply_raw_animation_edit(&original, &payload, "operation").unwrap();
        assert_eq!(actual["duration"], json!(100.0));
        assert_eq!(actual["startTime"], json!(20.0));
        assert!(actual["duration"].as_i64().is_none());
        assert_eq!(
            actual["animations"]["params.gain"]["keys"][0]["time"].as_i64(),
            Some(50)
        );
    }

    #[test]
    fn text_paste_skips_speed_without_losing_supported_ordinary_keys() {
        let original = json!({"id":"e","type":"text","startTime":10,"duration":100,
            "params":{"opacity":0.2},"opaque":{"keep":[1,false]}});
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"e",
        "action":"paste","items":[
            {"propertyPath":"retime.speed","time":30,"value":2,"keyframeId":"speed"},
            {"propertyPath":"opacity","time":30,"value":0.8,"keyframeId":"ordinary",
                "descriptor":{"version":1,"target":{"kind":"element-param","elementType":"text","paramKey":"opacity"},
                    "codec":"scalar-number-v1","value":{"type":"number","defaultValue":1,"step":0.01,"min":0,"max":1}}}
        ]});
        let next = apply_raw_animation_edit(&original, &payload, "paste").unwrap();
        let mut expected = original.clone();
        expected["animations"] = json!({"opacity":{"keys":[{"id":"ordinary","time":30,
            "value":0.8,"segmentToNext":"linear","tangentMode":"flat"}]}});
        assert_eq!(next, expected);
        assert!(next.get("retime").is_none());
    }
}
