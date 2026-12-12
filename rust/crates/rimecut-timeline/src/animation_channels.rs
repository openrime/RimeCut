//! Data-level edits of one property channel; document/source/base persistence belongs to callers.
//! Leaf samples deliberately bypass descriptor coercion, matching animation/resolve.ts.

use serde_json::{json, Map, Value};

use crate::animation_descriptor::AnimationTarget;
use crate::animation_domain::{normalize_raw_scalar_channel, scalar_value_at, upsert_scalar_key};

const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;

fn input_time(time: i64) -> Result<(), String> {
    if (0..=MAX_SAFE_TICK).contains(&time) {
        Ok(())
    } else {
        Err("animation time must be a nonnegative safe integer".into())
    }
}

fn finite(value: &Value, field: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or_else(|| format!("{field} must be a finite number"))
}

fn signed_tick(value: &Value, field: &str) -> Result<i64, String> {
    value
        .as_i64()
        .filter(|time| (-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(time))
        .ok_or_else(|| format!("{field} must be a signed safe integer"))
}

fn key_time(key: &Value) -> i64 {
    // The storage validator runs before every use.
    key["time"].as_i64().unwrap_or_default()
}

fn is_leaf(data: &Value) -> bool {
    data.get("keys").is_some_and(Value::is_array)
}

fn is_scalar(channel: &Value) -> bool {
    channel.get("extrapolation").is_some()
        || channel["keys"]
            .as_array()
            .is_some_and(|keys| keys.iter().any(|key| key.get("segmentToNext").is_some()))
}

fn validate_handle(value: &Value, name: &str, patch: bool) -> Result<(), String> {
    let object = value
        .as_object()
        .ok_or("animation handle must be an object")?;
    // Shared normalization may serialize an integral clamped dt as a JSON float.
    let dt = finite(&value["dt"], "animation handle dt")?;
    if dt.fract() != 0.0 || dt.abs() > MAX_SAFE_TICK as f64 {
        return Err("animation handle dt must be a signed safe integer".into());
    }
    finite(&value["dv"], "animation handle dv")?;
    if patch {
        if object
            .keys()
            .any(|key| !matches!(key.as_str(), "dt" | "dv"))
        {
            return Err("animation handle patch contains an unknown field".into());
        }
        if (name == "leftHandle" && dt > 0.0) || (name == "rightHandle" && dt < 0.0) {
            return Err("animation handle dt has the wrong direction".into());
        }
    }
    Ok(())
}

fn validate_channel(channel: &Value) -> Result<(), String> {
    let keys = channel["keys"]
        .as_array()
        .ok_or("animation keys must be an array")?;
    let scalar = is_scalar(channel);
    if let Some(extrapolation) = channel
        .get("extrapolation")
        .filter(|value| !value.is_null())
    {
        let object = extrapolation
            .as_object()
            .ok_or("animation extrapolation must be an object")?;
        for name in ["before", "after"] {
            if let Some(mode) = object.get(name).filter(|value| !value.is_null()) {
                if !matches!(mode.as_str(), Some("hold" | "linear")) {
                    return Err("unsupported animation extrapolation".into());
                }
            }
        }
    }
    for key in keys {
        if !key.is_object() {
            return Err("animation key must be an object".into());
        }
        if key["id"].as_str().is_none() {
            return Err("animation key id must be a string".into());
        }
        signed_tick(&key["time"], "animation key time")?;
        if scalar || key["value"].is_number() {
            finite(&key["value"], "animation key value")?;
        } else if !key["value"].is_boolean() && !key["value"].is_string() {
            return Err(
                "discrete animation value must be a native boolean, string, or finite number"
                    .into(),
            );
        }
        for name in ["leftHandle", "rightHandle"] {
            if let Some(handle) = key.get(name) {
                validate_handle(handle, name, false)?;
            }
        }
        if let Some(segment) = key.get("segmentToNext").filter(|value| !value.is_null()) {
            if !matches!(segment.as_str(), Some("step" | "linear" | "bezier")) {
                return Err("unsupported animation segmentToNext".into());
            }
        }
        if let Some(tangent) = key.get("tangentMode").filter(|value| !value.is_null()) {
            if !matches!(
                tangent.as_str(),
                Some("auto" | "aligned" | "broken" | "flat")
            ) {
                return Err("unsupported animation tangentMode".into());
            }
        }
    }
    Ok(())
}

fn validate_storage(data: &Value) -> Result<(), String> {
    if data.is_null() {
        return Ok(());
    }
    let object = data
        .as_object()
        .ok_or("animation channel data must be an object")?;
    if object.contains_key("keys") {
        return validate_channel(data);
    }
    for value in object.values() {
        if value.get("keys").is_some() {
            validate_channel(value)?;
        }
    }
    Ok(())
}

fn channels(data: &Value) -> impl Iterator<Item = (&str, &Value)> {
    let leaf = is_leaf(data).then_some(("value", data));
    let composite = (!is_leaf(data)).then(|| data.as_object()).flatten();
    leaf.into_iter()
        .chain(composite.into_iter().flat_map(|object| {
            object
                .iter()
                .filter(|(_, value)| is_leaf(value))
                .map(|(key, value)| (key.as_str(), value))
        }))
}

fn component_channel<'a>(data: &'a Value, component: &str) -> Option<&'a Value> {
    if is_leaf(data) {
        return (component == "value").then_some(data);
    }
    data.get(component).filter(|channel| is_leaf(channel))
}

fn fresh_channel(data: Option<&Value>) -> Value {
    // Codec replacement resets owned fields, never opaque channel extensions.
    let mut object = data.and_then(Value::as_object).cloned().unwrap_or_default();
    object.remove("extrapolation");
    object.insert("keys".into(), json!([]));
    Value::Object(object)
}

fn normalize(channel: &Value) -> Result<Value, String> {
    if is_scalar(channel) {
        return normalize_raw_scalar_channel(channel);
    }
    let mut result = channel.clone();
    result["keys"]
        .as_array_mut()
        .ok_or("animation keys must be an array")?
        .sort_by_key(key_time);
    Ok(result)
}

fn set_component(data: &mut Value, component: &str, channel: Value) {
    if is_leaf(data) {
        *data = channel;
    } else {
        data[component] = channel;
    }
}

/// The host supplies one ID. The primary component chooses intent, while each
/// occupied component retains its own key identity, just like upsertPathKeyframe.
pub(crate) fn upsert_raw_channel(
    data: Option<&Value>,
    target: &AnimationTarget,
    time: i64,
    value: &Value,
    keyframe_id: &str,
    interpolation: Option<&str>,
) -> Result<Value, String> {
    input_time(time)?;
    if keyframe_id.is_empty() {
        return Err("host keyframe ID must not be empty".into());
    }
    if !matches!(interpolation, None | Some("linear" | "hold" | "bezier")) {
        return Err("unsupported animation interpolation".into());
    }
    let scalar = target.is_scalar() || target.shared_easing();
    if !scalar && interpolation.is_some_and(|mode| mode != "hold") {
        return Err("discrete animation interpolation must be hold".into());
    }
    if let Some(data) = data {
        validate_storage(data)?;
    }
    let coerced = target.coerce(value)?;
    let components = target.decompose(&coerced)?;
    let primary_name = target.component_keys().first().copied().unwrap_or("value");
    let primary = data.and_then(|data| component_channel(data, primary_name));
    let primary_keys = primary.and_then(|channel| channel["keys"].as_array());
    let existing = primary_keys.and_then(|keys| {
        keys.iter()
            .filter(|key| key["id"].as_str() == Some(keyframe_id))
            .min_by_key(|key| key_time(key))
            .or_else(|| keys.iter().find(|key| key_time(key) == time))
    });
    let intended_id = existing
        .and_then(|key| key["id"].as_str())
        .unwrap_or(keyframe_id);
    let mut result = if target.shared_easing() {
        let mut object = data.and_then(Value::as_object).cloned().unwrap_or_default();
        if data.is_some_and(is_leaf) {
            object.remove("keys");
            object.remove("extrapolation");
        }
        Value::Object(object)
    } else {
        json!({})
    };
    for (component, value) in components {
        let current = data.and_then(|data| component_channel(data, &component));
        let replacement;
        let channel = if let Some(channel) = current.filter(|channel| is_scalar(channel) == scalar)
        {
            channel
        } else {
            let raw = if target.shared_easing() {
                data.filter(|data| !is_leaf(data))
                    .and_then(|data| data.get(&component))
            } else {
                data
            };
            replacement = fresh_channel(raw);
            &replacement
        };
        let updated = if scalar {
            upsert_scalar_key(
                channel,
                intended_id,
                time,
                finite(&value, "animation value")?,
                interpolation,
            )?
        } else {
            let mut updated = normalize(channel)?;
            let keys = updated["keys"]
                .as_array_mut()
                .ok_or("animation keys must be an array")?;
            let by_id = keys
                .iter()
                .position(|key| key["id"].as_str() == Some(intended_id));
            let index = by_id.or_else(|| keys.iter().position(|key| key_time(key) == time));
            if let Some(index) = index {
                keys[index]["value"] = value;
                if by_id.is_some() {
                    keys[index]["time"] = json!(time);
                }
            } else {
                keys.push(json!({"id":intended_id,"time":time,"value":value}));
            }
            keys.sort_by_key(key_time);
            updated
        };
        if target.shared_easing() {
            result[component] = updated;
        } else {
            result = updated;
        }
    }
    Ok(result)
}

pub(crate) fn remove_raw_channel_keys(
    data: &Value,
    ids: &[String],
) -> Result<Option<Value>, String> {
    validate_storage(data)?;
    let matches = |key: &Value| {
        key["id"]
            .as_str()
            .is_some_and(|id| ids.iter().any(|candidate| candidate == id))
    };
    if !channels(data).any(|(_, channel)| {
        channel["keys"]
            .as_array()
            .is_some_and(|keys| keys.iter().any(&matches))
    }) {
        return Ok(has_raw_channel_keys(data).then(|| data.clone()));
    }
    let mut result = data.clone();
    for (component, channel) in channels(data) {
        let original_keys = channel["keys"]
            .as_array()
            .ok_or("animation keys must be an array")?;
        if original_keys.is_empty() {
            if let Some(object) = result.as_object_mut() {
                object.remove(component);
            }
            continue;
        }
        if !original_keys.iter().any(&matches) {
            continue;
        }
        let mut updated = channel.clone();
        let keys = updated["keys"]
            .as_array_mut()
            .ok_or("animation keys must be an array")?;
        keys.retain(|key| !matches(key));
        if keys.is_empty() {
            if is_leaf(data) {
                return Ok(None);
            }
            if let Some(object) = result.as_object_mut() {
                object.remove(component);
            }
        } else {
            set_component(&mut result, component, normalize(&updated)?);
        }
    }
    Ok(has_raw_channel_keys(&result).then_some(result))
}

/// Move a set of IDs simultaneously from the original stored channel ordering.
/// Occupancy rejects collisions involving a requested key in final positions;
/// unrelated, pre-existing duplicate ticks are neither deduplicated nor rejected.
pub(crate) fn move_raw_channel_keys(
    data: &Value,
    moves: &[(String, i64)],
    reject_occupied: bool,
) -> Result<Value, String> {
    for (index, (id, time)) in moves.iter().enumerate() {
        input_time(*time)?;
        if moves[..index].iter().any(|(previous, _)| previous == id) {
            return Err(format!("duplicate animation key move ID: {id}"));
        }
    }
    validate_storage(data)?;
    if moves.is_empty() {
        return Ok(data.clone());
    }

    let mut found = vec![false; moves.len()];
    let mut plans = Vec::new();
    for (component, channel) in channels(data) {
        let keys = channel["keys"]
            .as_array()
            .ok_or("animation keys must be an array")?;
        let mut selected = Vec::new();
        for (request_index, (id, time)) in moves.iter().enumerate() {
            // TS retimeKeyframe uses findIndex before sorting duplicate IDs.
            if let Some(index) = keys
                .iter()
                .position(|key| key["id"].as_str() == Some(id.as_str()))
            {
                found[request_index] = true;
                selected.push((index, *time));
            }
        }
        if selected.is_empty() {
            continue;
        }
        if reject_occupied {
            for &(index, destination) in &selected {
                for (other_index, key) in keys.iter().enumerate() {
                    if other_index == index {
                        continue;
                    }
                    let final_time = selected
                        .iter()
                        .find(|(selected_index, _)| *selected_index == other_index)
                        .map(|(_, time)| *time)
                        .unwrap_or_else(|| key_time(key));
                    if final_time == destination {
                        return Err(format!(
                            "animation destination time is occupied in component {component}"
                        ));
                    }
                }
            }
        }
        plans.push((component, channel, selected));
    }
    if let Some(index) = found.iter().position(|found| !found) {
        return Err(format!(
            "animation keyframe does not exist: {}",
            moves[index].0
        ));
    }

    // Validate every component before constructing edits; normalize each once.
    let mut result = data.clone();
    for (component, channel, selected) in plans {
        let mut updated = channel.clone();
        for (index, time) in selected {
            updated["keys"][index]["time"] = json!(time);
        }
        set_component(&mut result, component, normalize(&updated)?);
    }
    Ok(result)
}

fn validate_curve_patch(patch: &Value) -> Result<&Map<String, Value>, String> {
    let object = patch
        .as_object()
        .ok_or("animation curve patch must be an object")?;
    for (name, value) in object {
        match name.as_str() {
            "leftHandle" | "rightHandle" if value.is_null() => {}
            "leftHandle" | "rightHandle" => validate_handle(value, name, true)?,
            "segmentToNext" if matches!(value.as_str(), Some("step" | "linear" | "bezier")) => {}
            "tangentMode"
                if matches!(value.as_str(), Some("auto" | "aligned" | "broken" | "flat")) => {}
            _ => {
                return Err(format!(
                    "unsupported animation curve patch field or value: {name}"
                ))
            }
        }
    }
    Ok(object)
}

pub(crate) fn patch_raw_channel_curve(
    data: &Value,
    component: &str,
    id: &str,
    patch: &Value,
) -> Result<Value, String> {
    let patch = validate_curve_patch(patch)?;
    validate_storage(data)?;
    let Some(channel) = component_channel(data, component) else {
        return Ok(data.clone());
    };
    if !is_scalar(channel) {
        return Err("animation curve patch requires a scalar channel".into());
    }
    let keys = channel["keys"]
        .as_array()
        .ok_or("animation keys must be an array")?;
    let Some(index) = keys.iter().position(|key| key["id"].as_str() == Some(id)) else {
        return Ok(data.clone());
    };
    let mut updated = channel.clone();
    let key = updated["keys"][index]
        .as_object_mut()
        .ok_or("animation key must be an object")?;
    for (name, value) in patch {
        if matches!(name.as_str(), "leftHandle" | "rightHandle") {
            if value.is_null() {
                key.remove(name);
            } else {
                // A handle edit owns dt/dv, not the persisted extension metadata.
                let mut handle = key
                    .get(name)
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                handle.insert("dt".into(), value["dt"].clone());
                handle.insert("dv".into(), value["dv"].clone());
                key.insert(name.clone(), Value::Object(handle));
            }
        } else {
            key.insert(name.clone(), value.clone());
        }
    }
    let mut result = data.clone();
    set_component(
        &mut result,
        component,
        normalize_raw_scalar_channel(&updated)?,
    );
    Ok(result)
}

/// Sampling is not a write: do not step-snap, range-clamp, or coerce leaf values.
pub(crate) fn sample_raw_channel(
    data: Option<&Value>,
    target: &AnimationTarget,
    base: &Value,
    time: i64,
) -> Result<Value, String> {
    // Incoming operation times are canonical i64 ticks, not raw JSON numbers.
    input_time(time)?;
    let Some(data) = data.filter(|data| !data.is_null()) else {
        return Ok(base.clone());
    };
    if !data.is_object() {
        return Ok(base.clone());
    }
    validate_storage(data)?;
    if is_leaf(data) {
        if base.is_number() {
            return Ok(json!(scalar_value_at(
                data,
                time,
                finite(base, "animation base value")?
            )?));
        }
        if (!base.is_string() && !base.is_boolean()) || is_scalar(data) {
            return Ok(base.clone());
        }
        // Stable sorting followed by a forward hold scan is equivalently a
        // last-on-ties maximum among preceding keys, without allocating a sort.
        let sampled = data["keys"]
            .as_array()
            .ok_or("animation keys must be an array")?
            .iter()
            .filter(|key| key_time(key) <= time)
            .max_by_key(|key| key_time(key));
        return Ok(sampled.map(|key| &key["value"]).unwrap_or(base).clone());
    }
    if !target.shared_easing() {
        return Ok(base.clone());
    }
    // resolve.ts gates on key presence, not truthiness or channel recognition.
    let component_keys = target.component_keys();
    if component_keys.iter().any(|key| data.get(*key).is_none()) {
        return Ok(base.clone());
    }
    let mut components = match target.decompose(base) {
        Ok(components) => components,
        Err(_) => return Ok(base.clone()),
    };
    for (component, value) in &mut components {
        let fallback = finite(value, "animation base component")?;
        if let Some(channel) = component_channel(data, component) {
            *value = json!(scalar_value_at(channel, time, fallback)?);
        }
    }
    target.compose(&components)
}

pub(crate) fn has_raw_channel_keys(data: &Value) -> bool {
    channels(data).any(|(_, channel)| {
        channel["keys"]
            .as_array()
            .is_some_and(|keys| !keys.is_empty())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::animation_descriptor::resolve_animation_target;
    use serde_json::json;

    fn target(spec: Value) -> AnimationTarget {
        let codec = match spec["type"].as_str().unwrap() {
            "number" => "scalar-number-v1",
            "boolean" => "discrete-boolean-v1",
            "color" => "linear-rgba-v1",
            _ => "discrete-string-v1",
        };
        resolve_animation_target(
            &json!({"type":"graphic","definitionId":"fixture","params":{}}),
            "params.fixture",
            &json!({"version":1,"target":{"kind":"graphic-param","elementType":"graphic","paramKey":"fixture","definitionId":"fixture"},"codec":codec,"value":spec}),
        ).unwrap()
    }

    fn number_target() -> AnimationTarget {
        target(json!({"type":"number","defaultValue":0,"step":0.01,"min":0,"max":1}))
    }

    #[test]
    fn scalar_upsert_keeps_identity_extensions_and_curve() {
        let channel = json!({"extension":{"keep":true},"extrapolation":{"after":"linear","future":3},"keys":[
            {"id":"a","time":0,"value":0,"segmentToNext":"bezier","tangentMode":"broken","rightHandle":{"dt":3,"dv":2,"opaque":7},"tag":"keep"},
            {"id":"b","time":10,"value":1,"segmentToNext":"linear","leftHandle":{"dt":-3,"dv":-2}}
        ]});
        let edited = upsert_raw_channel(
            Some(&channel),
            &number_target(),
            0,
            &json!(0.4),
            "host",
            None,
        )
        .unwrap();
        assert_eq!(edited["keys"][0]["id"], "a");
        assert_eq!(
            edited["keys"][0]["rightHandle"],
            channel["keys"][0]["rightHandle"]
        );
        assert_eq!(edited["keys"][0]["tag"], "keep");
        assert_eq!(edited["extension"], channel["extension"]);
        assert_eq!(edited["extrapolation"], channel["extrapolation"]);
        assert_eq!(edited["keys"][0]["segmentToNext"], "bezier");
        let held = upsert_raw_channel(
            Some(&edited),
            &number_target(),
            2,
            &json!(0.5),
            "a",
            Some("hold"),
        )
        .unwrap();
        assert_eq!(held["keys"][0]["id"], "a");
        assert_eq!(held["keys"][0]["time"], 2);
        assert_eq!(held["keys"][0]["segmentToNext"], "step");
        assert_eq!(held["keys"][0]["tangentMode"], "broken");
        assert_eq!(held["keys"][0]["rightHandle"]["opaque"], 7);
    }

    #[test]
    fn fresh_scalar_and_wrong_codec_are_marker_discriminated() {
        let numeric_discrete = json!({"keys":[{"id":"old","time":4,"value":0.1}],"oldCodec":true});
        let actual = upsert_raw_channel(
            Some(&numeric_discrete),
            &number_target(),
            4,
            &json!(0.9),
            "host",
            None,
        )
        .unwrap();
        assert_eq!(
            actual,
            json!({"oldCodec":true,"keys":[{"id":"old","time":4,"value":0.9,"segmentToNext":"linear","tangentMode":"flat"}]})
        );
        let bool_target = target(json!({"type":"boolean","defaultValue":false}));
        let scalar = json!({"extrapolation":{},"opaque":{"keep":true},"keys":[{"id":"old","time":0,"value":0,"segmentToNext":"bezier"}]});
        let actual =
            upsert_raw_channel(Some(&scalar), &bool_target, 4, &json!(true), "host", None).unwrap();
        assert_eq!(
            actual,
            json!({"opaque":{"keep":true},"keys":[{"id":"host","time":4,"value":true}]})
        );
        assert!(actual.get("extrapolation").is_none());
        assert!(upsert_raw_channel(None, &number_target(), 0, &json!(1), "", None).is_err());
    }

    #[test]
    fn color_primary_id_aligns_intent_but_component_time_ids_survive() {
        let color = target(json!({"type":"color","defaultValue":"#000000"}));
        let data = json!({
            "r":{"keys":[{"id":"primary","time":8,"value":0,"segmentToNext":"linear"}]},
            "g":{"keys":[{"id":"green","time":8,"value":0,"segmentToNext":"linear"}]},
            "b":{"keys":[{"id":"blue","time":8,"value":0,"segmentToNext":"linear"}]},
            "opaque":{"keep":true}
        });
        let actual =
            upsert_raw_channel(Some(&data), &color, 8, &json!("#ffffff"), "host", None).unwrap();
        for (component, id) in [
            ("r", "primary"),
            ("g", "green"),
            ("b", "blue"),
            ("a", "primary"),
        ] {
            assert_eq!(actual[component]["keys"][0]["id"], id);
            assert_eq!(actual[component]["keys"][0]["time"], 8);
            assert_eq!(actual[component]["keys"][0]["value"], 1.0);
        }
        assert_eq!(actual["opaque"], data["opaque"]);
    }

    #[test]
    fn discrete_upsert_and_sampling_are_native_strict_and_hold() {
        let select =
            target(json!({"type":"select","defaultValue":"base","options":["base","a","b","c"]}));
        let data = json!({"opaque":7,"keys":[
            {"id":"z","time":8,"value":"c"},
            {"id":"x","time":4,"value":"a","tag":true},
            {"id":"y","time":4,"value":"b"}
        ]});
        assert_eq!(
            sample_raw_channel(Some(&data), &select, &json!("base"), 3).unwrap(),
            "base"
        );
        assert_eq!(
            sample_raw_channel(Some(&data), &select, &json!("base"), 4).unwrap(),
            "b"
        );
        assert_eq!(
            sample_raw_channel(Some(&data), &select, &json!("base"), 7).unwrap(),
            "b"
        );
        assert_eq!(
            sample_raw_channel(Some(&data), &select, &json!("base"), 99).unwrap(),
            "c"
        );
        let actual =
            upsert_raw_channel(Some(&data), &select, 4, &json!("c"), "host", Some("hold")).unwrap();
        assert_eq!(actual["keys"][0]["id"], "x");
        assert_eq!(actual["keys"][0]["tag"], true);
        assert_eq!(actual["keys"][1]["id"], "y");
        assert_eq!(actual["opaque"], 7);
        for (value, interpolation) in [
            (json!("invalid"), None),
            (json!(false), None),
            (json!("a"), Some("linear")),
        ] {
            assert!(
                upsert_raw_channel(Some(&data), &select, 4, &value, "host", interpolation).is_err()
            );
        }
    }

    #[test]
    fn removal_visits_every_channel_and_drops_empty_storage_not_extensions() {
        let data = json!({
            "r":{"keys":[{"id":"drop","time":0,"value":1,"segmentToNext":"linear"}]},
            "custom":{"tag":3,"keys":[{"id":"drop","time":0,"value":"x"},{"id":"drop","time":2,"value":"y"}]},
            "survivor":{"keys":[{"id":"keep","time":1,"value":false}]},
            "opaque":{"keep":true}
        });
        let actual = remove_raw_channel_keys(&data, &["drop".into()])
            .unwrap()
            .unwrap();
        assert!(actual.get("r").is_none());
        assert!(actual.get("custom").is_none());
        assert_eq!(actual["opaque"], data["opaque"]);
        assert_eq!(actual["survivor"], data["survivor"]);
        assert!(has_raw_channel_keys(&actual));
        assert!(remove_raw_channel_keys(&actual, &["keep".into()])
            .unwrap()
            .is_none());
        assert!(!has_raw_channel_keys(&json!({"opaque":{"keep":true}})));
        assert_eq!(
            remove_raw_channel_keys(&data, &["missing".into()]).unwrap(),
            Some(data.clone())
        );
    }

    #[test]
    fn movement_uses_first_stored_duplicate_and_preflights_all_collisions() {
        let data = json!({
            "r":{"keys":[{"id":"same","time":8,"value":1,"segmentToNext":"linear","tag":"first"},{"id":"same","time":2,"value":2,"segmentToNext":"linear"}]},
            "extra":{"keys":[{"id":"same","time":4,"value":"a"},{"id":"other","time":10,"value":"b"}]},
            "opaque":true
        });
        assert!(move_raw_channel_keys(&data, &[("same".into(), 10)], true).is_err());
        assert_eq!(data["r"]["keys"][0]["time"], 8);
        let actual = move_raw_channel_keys(&data, &[("same".into(), 10)], false).unwrap();
        assert_eq!(actual["r"]["keys"][0]["time"], 2);
        assert_eq!(actual["r"]["keys"][1]["time"], 10);
        assert_eq!(actual["r"]["keys"][1]["tag"], "first");
        assert_eq!(actual["extra"]["keys"][0]["id"], "same");
        assert_eq!(actual["extra"]["keys"][0]["time"], 10);
        assert_eq!(actual["extra"]["keys"][1]["id"], "other");
        assert_eq!(actual["opaque"], true);
        assert!(move_raw_channel_keys(&data, &[("missing".into(), 10)], true).is_err());
    }

    #[test]
    fn curve_patch_preserves_metadata_clears_and_clamps_without_linking() {
        let data = json!({"extension":true,"keys":[
            {"id":"a","time":0,"value":0,"segmentToNext":"bezier","rightHandle":{"dt":3,"dv":4}},
            {"id":"b","time":10,"value":1,"segmentToNext":"linear","tangentMode":"broken","leftHandle":{"dt":-3,"dv":-4,"opaque":5},"rightHandle":{"dt":3,"dv":4},"tag":7},
            {"id":"c","time":20,"value":2,"segmentToNext":"linear"}
        ]});
        let actual = patch_raw_channel_curve(
            &data,
            "value",
            "b",
            &json!({"leftHandle":{"dt":-99,"dv":-9},"rightHandle":null,"tangentMode":"aligned"}),
        )
        .unwrap();
        assert_eq!(
            actual["keys"][1]["leftHandle"],
            json!({"dt":-10.0,"dv":-9,"opaque":5})
        );
        assert!(actual["keys"][1].get("rightHandle").is_none());
        assert_eq!(actual["keys"][1]["tag"], 7);
        assert_eq!(actual["extension"], true);
        let endpoint =
            patch_raw_channel_curve(&data, "value", "a", &json!({"leftHandle":{"dt":-2,"dv":1}}))
                .unwrap();
        assert!(endpoint["keys"][0].get("leftHandle").is_none());
        for patch in [
            json!({"unknown":true}),
            json!({"segmentToNext":"hold"}),
            json!({"tangentMode":"smooth"}),
            json!({"leftHandle":{"dt":1,"dv":0}}),
            json!({"rightHandle":{"dt":0.5,"dv":0}}),
            json!({"rightHandle":{"dt":1,"dv":0,"unknown":true}}),
        ] {
            assert!(patch_raw_channel_curve(&data, "value", "a", &patch).is_err());
        }
    }

    #[test]
    fn curve_patch_is_component_local_and_updates_first_duplicate_only() {
        let channel = json!({"keys":[{"id":"x","time":2,"value":1,"segmentToNext":"linear"},{"id":"x","time":4,"value":2,"segmentToNext":"linear"}]});
        let data = json!({"r":channel,"g":channel,"opaque":7});
        let actual =
            patch_raw_channel_curve(&data, "r", "x", &json!({"segmentToNext":"step"})).unwrap();
        assert_eq!(actual["r"]["keys"][0]["segmentToNext"], "step");
        assert_eq!(actual["r"]["keys"][1]["segmentToNext"], "linear");
        assert_eq!(actual["g"], data["g"]);
        assert_eq!(actual["opaque"], 7);
    }

    #[test]
    fn sampling_uses_independent_linear_hold_bezier_and_extrapolation_oracles() {
        let target = number_target();
        let linear = json!({"extrapolation":{"before":"linear","after":"linear"},"keys":[
            {"id":"a","time":10,"value":2,"segmentToNext":"linear"},
            {"id":"b","time":20,"value":6,"segmentToNext":"linear"}
        ]});
        for (time, expected) in [(0, -2.0), (10, 2.0), (15, 4.0), (20, 6.0), (30, 10.0)] {
            assert_eq!(
                sample_raw_channel(Some(&linear), &target, &json!(0.3), time).unwrap(),
                expected
            );
        }
        let held = json!({"keys":[{"id":"a","time":0,"value":2,"segmentToNext":"step"},{"id":"b","time":10,"value":6,"segmentToNext":"linear"}]});
        assert_eq!(
            sample_raw_channel(Some(&held), &target, &json!(0), 5).unwrap(),
            2.0
        );
        let bezier = json!({"keys":[
            {"id":"a","time":0,"value":0,"segmentToNext":"bezier","rightHandle":{"dt":4,"dv":4}},
            {"id":"b","time":12,"value":12,"segmentToNext":"linear","leftHandle":{"dt":-4,"dv":-4}}
        ]});
        let actual = sample_raw_channel(Some(&bezier), &target, &json!(0), 6)
            .unwrap()
            .as_f64()
            .unwrap();
        assert!((actual - 6.0).abs() < 0.0001);
        assert_eq!(
            sample_raw_channel(
                Some(&json!({"keys":[{"id":"x","time":0,"value":9}]})),
                &target,
                &json!(0.3),
                0
            )
            .unwrap(),
            0.3
        );
        assert_eq!(
            sample_raw_channel(None, &target, &json!(0.333), 0).unwrap(),
            0.333
        );
    }

    #[test]
    fn color_sampling_requires_all_component_keys_then_falls_back_per_component() {
        let target = target(json!({"type":"color","defaultValue":"#000000"}));
        let data = json!({"r":{"keys":[{"id":"r","time":0,"value":1,"segmentToNext":"linear"}]},"g":{"keys":[]},"opaque":true});
        assert_eq!(
            sample_raw_channel(Some(&data), &target, &json!("blue"), 0).unwrap(),
            "blue"
        );
        let complete = json!({"r":data["r"],"g":{"keys":[]},"b":null,"a":{"opaque":true}});
        assert_eq!(
            sample_raw_channel(Some(&complete), &target, &json!("blue"), 0).unwrap(),
            "#ff00ff"
        );
        assert_eq!(
            sample_raw_channel(None, &target, &json!("blue"), 0).unwrap(),
            "blue"
        );
        let legacy_leaf = json!({"keys":[{"id":"legacy","time":4,"value":"red"}]});
        assert_eq!(
            sample_raw_channel(Some(&legacy_leaf), &target, &json!("blue"), 3).unwrap(),
            "blue"
        );
        assert_eq!(
            sample_raw_channel(Some(&legacy_leaf), &target, &json!("blue"), 4).unwrap(),
            "red"
        );
    }

    #[test]
    fn upsert_preserves_duplicate_inputs_and_normalized_handles_remain_valid() {
        let data = json!({"keys":[
            {"id":"same","time":2,"value":0,"segmentToNext":"bezier","rightHandle":{"dt":99,"dv":1}},
            {"id":"same","time":6,"value":0.5,"segmentToNext":"linear"},
            {"id":"other","time":6,"value":1,"segmentToNext":"linear"}
        ]});
        let actual =
            upsert_raw_channel(Some(&data), &number_target(), 2, &json!(0.25), "same", None)
                .unwrap();
        assert_eq!(actual["keys"].as_array().unwrap().len(), 3);
        assert_eq!(actual["keys"][0]["value"], 0.25);
        assert_eq!(actual["keys"][1]["value"], 0.5);
        assert_eq!(actual["keys"][2]["id"], "other");
        assert_eq!(actual["keys"][0]["rightHandle"]["dt"], 4.0);
        let moved = move_raw_channel_keys(&actual, &[("same".into(), 3)], false).unwrap();
        assert_eq!(moved["keys"][0]["time"], 3);
        assert_eq!(moved["keys"][1]["time"], 6);
    }

    #[test]
    fn materializing_color_resets_leaf_storage_and_preserves_extensions() {
        let color = target(json!({"type":"color","defaultValue":"#000000"}));
        let leaf = json!({"keys":[{"id":"old","time":0,"value":1,"segmentToNext":"linear"}],"extrapolation":{},"opaque":{"keep":true}});
        let actual =
            upsert_raw_channel(Some(&leaf), &color, 0, &json!("#ffffff"), "host", None).unwrap();
        assert!(actual.get("keys").is_none());
        assert!(actual.get("extrapolation").is_none());
        assert_eq!(actual["opaque"], leaf["opaque"]);
        for component in ["r", "g", "b", "a"] {
            assert_eq!(actual[component]["keys"][0]["id"], "host");
        }
        let partial = json!({"r":{"opaque":7},"g":null,"future":true});
        let actual =
            upsert_raw_channel(Some(&partial), &color, 0, &json!("#ffffff"), "host", None).unwrap();
        assert_eq!(actual["r"]["opaque"], 7);
        assert_eq!(actual["future"], true);
    }

    #[test]
    fn malformed_owned_containers_and_unsafe_times_are_errors_not_partial_edits() {
        let target = number_target();
        for bad in [
            json!({"keys":{}}),
            json!({"keys":[null]}),
            json!({"keys":[{"id":"x","time":0.5,"value":1}]}),
            json!({"keys":[{"id":"x","time":9007199254740992_i64,"value":1}]}),
            json!({"keys":[{"id":"x","time":0,"value":1,"segmentToNext":"linear","leftHandle":{}}]}),
        ] {
            assert!(upsert_raw_channel(Some(&bad), &target, 0, &json!(0.5), "host", None).is_err());
            assert!(remove_raw_channel_keys(&bad, &["x".into()]).is_err());
            assert!(move_raw_channel_keys(&bad, &[("x".into(), 1)], false).is_err());
            assert!(sample_raw_channel(Some(&bad), &target, &json!(0), 0).is_err());
        }
        let composite = json!({"r":{"keys":[{"id":"x","time":0,"value":1,"segmentToNext":"linear"}]},"late":{"keys":"bad"}});
        assert!(remove_raw_channel_keys(&composite, &["x".into()]).is_err());
        assert!(move_raw_channel_keys(&composite, &[("x".into(), 1)], false).is_err());
        for time in [-1, 9007199254740992_i64] {
            assert!(upsert_raw_channel(None, &target, time, &json!(0), "host", None).is_err());
            assert!(move_raw_channel_keys(&composite, &[("x".into(), time)], false).is_err());
            assert!(sample_raw_channel(None, &target, &json!(0), time).is_err());
        }
    }

    #[test]
    fn simultaneous_swaps_and_vacated_ticks_preserve_full_raw_keys() {
        let data = json!({"opaque":true,"keys":[
            {"id":"a","time":2,"value":"A","tag":1},
            {"id":"b","time":5,"value":"B","tag":2},
            {"id":"c","time":8,"value":"C"}
        ]});
        assert_eq!(
            move_raw_channel_keys(&data, &[("a".into(), 5), ("b".into(), 2)], true).unwrap(),
            json!({"opaque":true,"keys":[
                {"id":"b","time":2,"value":"B","tag":2},
                {"id":"a","time":5,"value":"A","tag":1},
                {"id":"c","time":8,"value":"C"}
            ]})
        );
        assert_eq!(
            move_raw_channel_keys(
                &data,
                &[("a".into(), 5), ("b".into(), 8), ("c".into(), 11)],
                true
            )
            .unwrap(),
            json!({"opaque":true,"keys":[
                {"id":"a","time":5,"value":"A","tag":1},
                {"id":"b","time":8,"value":"B","tag":2},
                {"id":"c","time":11,"value":"C"}
            ]})
        );
    }

    #[test]
    fn simultaneous_stale_ids_duplicate_requests_and_unsafe_times_are_atomic_errors() {
        let data = json!({"keys":[{"id":"a","time":2,"value":true},{"id":"b","time":5,"value":false}],"opaque":7});
        for requests in [
            vec![("a".into(), 3), ("b".into(), 6), ("stale".into(), 7)],
            vec![("a".into(), 3), ("a".into(), 6)],
            vec![("a".into(), 3), ("b".into(), -1)],
            vec![("a".into(), 3), ("b".into(), 9_007_199_254_740_992)],
        ] {
            assert!(move_raw_channel_keys(&data, &requests, false).is_err());
        }
        assert_eq!(
            data,
            json!({"keys":[{"id":"a","time":2,"value":true},{"id":"b","time":5,"value":false}],"opaque":7})
        );
    }

    #[test]
    fn simultaneous_final_collisions_reject_or_preserve_stable_duplicate_order() {
        let data = json!({"keys":[{"id":"a","time":2,"value":"A"},{"id":"b","time":5,"value":"B"},{"id":"c","time":9,"value":"C"}]});
        assert!(move_raw_channel_keys(&data, &[("a".into(), 7), ("b".into(), 7)], true).is_err());
        assert!(move_raw_channel_keys(&data, &[("a".into(), 9), ("b".into(), 7)], true).is_err());
        assert_eq!(
            move_raw_channel_keys(&data, &[("a".into(), 7), ("b".into(), 7)], false).unwrap(),
            json!({"keys":[
                {"id":"a","time":7,"value":"A"},{"id":"b","time":7,"value":"B"},{"id":"c","time":9,"value":"C"}
            ]})
        );
    }

    #[test]
    fn simultaneous_moves_use_first_stored_id_and_preserve_unrelated_duplicate_times() {
        let data = json!({"opaque":true,"keys":[
            {"id":"same","time":8,"value":"first","tag":1},
            {"id":"same","time":2,"value":"second","tag":2},
            {"id":"x","time":4,"value":"x","tag":3},
            {"id":"y","time":4,"value":"y","tag":4}
        ]});
        assert_eq!(
            move_raw_channel_keys(&data, &[("same".into(), 10)], true).unwrap(),
            json!({"opaque":true,"keys":[
                {"id":"same","time":2,"value":"second","tag":2},
                {"id":"x","time":4,"value":"x","tag":3},
                {"id":"y","time":4,"value":"y","tag":4},
                {"id":"same","time":10,"value":"first","tag":1}
            ]})
        );
        assert!(move_raw_channel_keys(&data, &[("same".into(), 2)], true).is_err());
    }

    #[test]
    fn simultaneous_color_moves_keep_partial_ids_and_untouched_component_metadata() {
        let data = json!({
            "r":{"keys":[{"id":"a","time":2,"value":0,"segmentToNext":"bezier","tangentMode":"broken","rightHandle":{"dt":2,"dv":0.2,"tag":5},"keyTag":7},{"id":"b","time":8,"value":1,"segmentToNext":"linear","tangentMode":"flat","leftHandle":{"dt":-2,"dv":-0.2}}],"channelTag":3,"extrapolation":{"before":"hold","opaque":true}},
            "g":{"keys":[{"id":"a","time":2,"value":0.25,"segmentToNext":"linear","tangentMode":"flat"}],"channelTag":4},
            "b":{"keys":[{"id":"different","time":2,"value":0.5,"segmentToNext":"linear","leftHandle":{"dt":-99,"dv":3,"opaque":true}}]},
            "a":{"keys":[]},"opaque":{"keep":true}
        });
        assert_eq!(
            move_raw_channel_keys(&data, &[("a".into(), 3), ("b".into(), 9)], true).unwrap(),
            json!({
                "r":{"keys":[{"id":"a","time":3,"value":0,"segmentToNext":"bezier","tangentMode":"broken","rightHandle":{"dt":2,"dv":0.2,"tag":5},"keyTag":7},{"id":"b","time":9,"value":1,"segmentToNext":"linear","tangentMode":"flat","leftHandle":{"dt":-2,"dv":-0.2}}],"channelTag":3,"extrapolation":{"before":"hold","opaque":true}},
                "g":{"keys":[{"id":"a","time":3,"value":0.25,"segmentToNext":"linear","tangentMode":"flat"}],"channelTag":4},
                "b":{"keys":[{"id":"different","time":2,"value":0.5,"segmentToNext":"linear","leftHandle":{"dt":-99,"dv":3,"opaque":true}}]},
                "a":{"keys":[]},"opaque":{"keep":true}
            })
        );
    }

    #[test]
    fn simultaneous_move_preflights_late_malformed_components_atomically() {
        let data = json!({"r":{"keys":[{"id":"move","time":0,"value":true}]},"z":{"keys":"bad"},"opaque":7});
        assert!(move_raw_channel_keys(&data, &[("move".into(), 10)], false).is_err());
        assert_eq!(data["r"]["keys"][0]["time"], 0);
        assert_eq!(
            move_raw_channel_keys(&json!({"keys":[]}), &[], true).unwrap(),
            json!({"keys":[]})
        );
    }

    #[test]
    fn composite_sampling_returns_invalid_authored_base_unchanged() {
        let target = target(json!({"type":"color","defaultValue":"#000000"}));
        let complete =
            json!({"r":{"keys":[]},"g":{"keys":[]},"b":{"keys":[]},"a":{"keys":[]},"opaque":true});
        assert_eq!(
            sample_raw_channel(Some(&complete), &target, &json!("not-a-color"), 12).unwrap(),
            "not-a-color"
        );
        let partial = json!({"r":{"keys":[]},"g":{"keys":[]},"b":{"keys":[]}});
        assert_eq!(
            sample_raw_channel(Some(&partial), &target, &json!("not-a-color"), 12).unwrap(),
            "not-a-color"
        );
        assert!(upsert_raw_channel(None, &target, 0, &json!("not-a-color"), "host", None).is_err());
        let malformed = json!({"r":{"keys":[{"id":"x","time":0,"value":"invalid-scalar","segmentToNext":"linear"}]},"g":{"keys":[]},"b":{"keys":[]},"a":{"keys":[]}});
        assert!(sample_raw_channel(Some(&malformed), &target, &json!("not-a-color"), 12).is_err());
    }
}
