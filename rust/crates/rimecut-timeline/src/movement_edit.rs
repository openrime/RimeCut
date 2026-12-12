//! Lossless, atomic movement authoring on one raw element.

use crate::animation_channels::has_raw_channel_keys;
use crate::movement_domain::decode_raw_float_movement;
use serde_json::{json, Map, Value};

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
pub(crate) const CAMERA: [(&str, f64); 5] = [
    ("panorama.fov", 142.39687295379153),
    ("panorama.distortion", 0.6),
    ("panorama.pan", 0.0),
    ("panorama.tilt", 0.0),
    ("panorama.roll", 0.0),
];

fn object<'a>(value: &'a Value, name: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("{name} must be an object"))
}
fn exact(value: &Value, name: &str, allowed: &[&str]) -> Result<(), String> {
    for key in object(value, name)?.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unknown {name} field: {key}"));
        }
    }
    Ok(())
}
fn text<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{name} must be a non-empty string"))
}
fn finite(value: &Value, name: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|n| n.is_finite())
        .ok_or_else(|| format!("{name} must be finite"))
}
fn timing(value: &Value, name: &str, positive: bool) -> Result<f64, String> {
    let n = finite(value, name)?;
    if !(0.0..=MAX_SAFE).contains(&n) || (positive && n == 0.0) {
        return Err(format!(
            "{name} must be {} and within the safe timing range",
            if positive { "positive" } else { "nonnegative" }
        ));
    }
    Ok(n)
}
fn signed_timing(value: &Value, name: &str) -> Result<f64, String> {
    let n = finite(value, name)?;
    if n.abs() > MAX_SAFE {
        return Err(format!("{name} must be within the safe timing range"));
    }
    Ok(n)
}

// Math.round ties toward positive infinity; adding 0.5 first overflows MAX_SAFE.
fn js_round(n: f64) -> f64 {
    let floor = n.floor();
    let rounded = if n - floor >= 0.5 { floor + 1.0 } else { floor };
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn policy<'a>(payload: &'a Value, field: &str, allowed: &[&str]) -> Result<&'a str, String> {
    match payload.get(field) {
        None => Ok("exact"),
        Some(value) => value
            .as_str()
            .filter(|value| allowed.contains(value))
            .ok_or_else(|| format!("unsupported {field}")),
    }
}
fn end(start: f64, duration: f64) -> Result<f64, String> {
    if start > MAX_SAFE - duration || !(start + duration).is_finite() {
        return Err("movement end exceeds the safe timing range".into());
    }
    let result = start + duration;
    if duration > 0.0 && result <= start {
        return Err("movement duration is below timing precision".into());
    }
    Ok(result)
}
fn numeric(n: f64) -> Value {
    if n.fract() == 0.0 {
        json!(n as i64)
    } else {
        json!(n)
    }
}
fn easing(value: &Value) -> Result<(), String> {
    let values = value
        .as_array()
        .filter(|a| a.len() == 4)
        .ok_or("easing must contain four finite numbers")?;
    for (i, v) in values.iter().enumerate() {
        let n = finite(v, "easing")?;
        if (i == 0 || i == 2) && !(0.0..=1.0).contains(&n) {
            return Err("easing x coordinates must be within 0..1".into());
        }
    }
    Ok(())
}
fn params(value: &Value) -> Result<(), String> {
    for (path, value) in object(value, "movement params")? {
        if value.is_number() {
            finite(value, "movement param")?;
        } else if !value.is_string() && !value.is_boolean() {
            return Err(
                "movement params must be native finite numbers, strings or booleans".into(),
            );
        }
        if path == "panorama.mode"
            && !matches!(value.as_str(), Some("little-planet" | "erp" | "avm"))
        {
            return Err("unsupported panorama camera mode".into());
        }
    }
    Ok(())
}
fn channels(value: &Value, strict: bool, nonempty: bool) -> Result<(), String> {
    let map = object(value, "movement channels")?;
    if nonempty && map.is_empty() {
        return Err("preset channels must not be empty".into());
    }
    for (path, value) in map {
        if path.is_empty() {
            return Err("movement channel path must not be empty".into());
        }
        let keys = value
            .as_array()
            .filter(|keys| !keys.is_empty())
            .ok_or("movement channel requires keys")?;
        let mut previous = None;
        for key in keys {
            if strict {
                exact(key, "preset key", &["time", "value", "easing"])?;
            } else {
                object(key, "movement key")?;
            }
            let time = finite(&key["time"], "key time")?;
            if !(0.0..=1.0).contains(&time) || previous.is_some_and(|p| p >= time) {
                return Err(
                    "movement keys must be strictly ascending and normalized within 0..1".into(),
                );
            }
            finite(&key["value"], "key value")?;
            if let Some(e) = key.get("easing") {
                if strict && e.is_null() {
                    return Err("preset key easing must be a bezier tuple when present".into());
                }
                easing(e)?;
            }
            previous = Some(time);
        }
    }
    Ok(())
}

fn runtime_free(value: &Value) -> Result<(), String> {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if ["buffer", "nativeHandle", "textureHandle"]
                    .iter()
                    .any(|name| key.eq_ignore_ascii_case(name))
                {
                    return Err(format!("runtime field '{key}' is not portable"));
                }
                runtime_free(child)?;
            }
        }
        Value::Array(values) => {
            for child in values {
                runtime_free(child)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Validate strict, portable movement intent without resolving document state.
pub fn validate_movement_edit_payload(payload: &Value) -> Result<(), String> {
    crate::assert_no_pixel_payload(payload).map_err(|error| error.to_string())?;
    runtime_free(payload)?;
    object(payload, "movement edit payload")?;
    if payload["payloadVersion"].as_u64() != Some(1) {
        return Err("payloadVersion must be 1".into());
    }
    text(&payload["sourceTrackId"], "sourceTrackId")?;
    text(&payload["elementId"], "elementId")?;
    text(&payload["movementId"], "movementId")?;
    let action = text(&payload["action"], "action")?;
    let extra: &[&str] = match action {
        "apply-preset" => &["startTime", "preset", "startPolicy"],
        "update-range" => &["startTime", "duration", "timingPolicy"],
        "set-fov-endpoints" => &["startFov", "endFov"],
        "set-channel-curve" => &["propertyPath", "segmentIndex", "easing"],
        "set-transition-easing" => &["easing"],
        "remove" => &[],
        _ => return Err(format!("unknown movement edit action: {action}")),
    };
    for key in object(payload, "movement edit payload")?.keys() {
        if ![
            "payloadVersion",
            "sourceTrackId",
            "elementId",
            "action",
            "movementId",
        ]
        .contains(&key.as_str())
            && !extra.contains(&key.as_str())
        {
            return Err(format!("unknown movement edit field: {key}"));
        }
    }
    match action {
        "apply-preset" => {
            match policy(
                payload,
                "startPolicy",
                &["exact", "clamp-to-start", "clamp-to-element"],
            )? {
                "exact" => {
                    timing(&payload["startTime"], "startTime", false)?;
                }
                _ => {
                    signed_timing(&payload["startTime"], "startTime")?;
                }
            }
            let preset = &payload["preset"];
            exact(
                preset,
                "preset",
                &[
                    "id",
                    "label",
                    "duration",
                    "channels",
                    "params",
                    "relativeChannels",
                ],
            )?;
            text(&preset["id"], "preset id")?;
            preset["label"]
                .as_str()
                .ok_or("preset label must be a string")?;
            timing(&preset["duration"], "preset duration", true)?;
            channels(&preset["channels"], true, false)?;
            params(&preset["params"])?;
            if let Some(relative) = preset.get("relativeChannels") {
                for path in relative
                    .as_array()
                    .ok_or("relativeChannels must be an array")?
                {
                    text(path, "relative channel")?;
                }
            }
        }
        "update-range" => {
            let selected = policy(
                payload,
                "timingPolicy",
                &["exact", "move", "resize-left", "resize-right", "nudge"],
            )?;
            if selected == "exact" {
                if payload.get("startTime").is_none() && payload.get("duration").is_none() {
                    return Err("update-range requires startTime or duration".into());
                }
                if let Some(v) = payload.get("startTime") {
                    timing(v, "startTime", false)?;
                }
                if let Some(v) = payload.get("duration") {
                    timing(v, "duration", true)?;
                }
            } else {
                let (required, forbidden) = if selected == "resize-right" {
                    ("duration", "startTime")
                } else {
                    ("startTime", "duration")
                };
                if payload.get(required).is_none() || payload.get(forbidden).is_some() {
                    return Err(format!("{selected} requires only {required}"));
                }
                signed_timing(&payload[required], required)?;
            }
        }
        "set-fov-endpoints" => {
            finite(&payload["startFov"], "startFov")?;
            finite(&payload["endFov"], "endFov")?;
        }
        "set-channel-curve" => {
            text(&payload["propertyPath"], "propertyPath")?;
            let index = timing(&payload["segmentIndex"], "segmentIndex", false)?;
            if index.fract() != 0.0 {
                return Err("segmentIndex must be a safe integer".into());
            }
            let e = payload.get("easing").ok_or("easing is required")?;
            if !e.is_null() {
                easing(e)?;
            }
        }
        "set-transition-easing" => {
            let e = payload.get("easing").ok_or("easing is required")?;
            if !e.is_null() {
                easing(e)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn decode(raw: &Value) -> Result<time::FloatMovementRange, String> {
    text(&raw["id"], "movement id")?;
    text(&raw["presetId"], "movement presetId")?;
    if !raw["label"].is_string() {
        return Err("movement label must be a string".into());
    }
    channels(&raw["channels"], false, false)?;
    if let Some(value) = raw.get("params") {
        params(value)?;
    }
    if let Some(value) = raw.get("transitionEasing") {
        easing(value)?;
    }
    let range = decode_raw_float_movement(raw)?;
    timing(&raw["startTime"], "movement startTime", false)?;
    timing(&raw["duration"], "movement duration", true)?;
    end(range.start_time, range.duration)?;
    Ok(range)
}
fn take_ranges(element: &mut Value) -> Result<Vec<Value>, String> {
    match element
        .as_object_mut()
        .ok_or("movement element must be an object")?
        .remove("movements")
    {
        None => Ok(Vec::new()),
        Some(Value::Array(values)) => Ok(values),
        Some(_) => Err("movements must be an array".into()),
    }
}
fn manual(element: &Value, path: &str) -> Result<(), String> {
    let Some(animations) = element.get("animations").filter(|a| !a.is_null()) else {
        return Ok(());
    };
    if object(animations, "animations")?
        .get(path)
        .is_some_and(has_raw_channel_keys)
    {
        return Err(format!(
            "Remove manual keyframes on '{path}' before editing movement channels"
        ));
    }
    Ok(())
}
fn guard_channels(element: &Value, channel_map: &Value) -> Result<(), String> {
    for path in object(channel_map, "movement channels")?.keys() {
        manual(element, path)?;
    }
    Ok(())
}
fn base_mode(element: &Value) -> Result<&str, String> {
    if let Some(p) = element.get("params") {
        object(p, "element params")?;
    }
    match element["params"].get("panorama.mode") {
        None | Some(Value::Null) => Ok("little-planet"),
        Some(value) => match value.as_str() {
            Some(mode @ ("little-planet" | "erp" | "avm")) => Ok(mode),
            _ => Err("unsupported panorama camera mode".into()),
        },
    }
}
fn inherited_mode(
    track: &time::CompiledMovementTrack,
    element: &Value,
    at: f64,
) -> Result<String, String> {
    let fallback = base_mode(element)?;
    match track.evaluate_discrete_at("panorama.mode", at) {
        None => Ok(fallback.to_owned()),
        Some(time::DiscreteParamValue::String(mode))
            if mode == "little-planet" || mode == "erp" || mode == "avm" =>
        {
            Ok(mode)
        }
        _ => Err("unsupported inherited panorama camera mode".into()),
    }
}
fn eligible(element: &Value, ranges: &[Value], media: Option<&Value>) -> Result<bool, String> {
    let has_params = match element.get("params") {
        None => false,
        Some(value) => object(value, "element params")?
            .keys()
            .any(|path| path.starts_with("panorama.")),
    };
    // The document executor binds this metadata from the actual matching mediaId.
    let projection = media
        .and_then(|v| v.get("panoramic"))
        .and_then(|v| v.get("projection"))
        .and_then(Value::as_str);
    Ok(!ranges.is_empty()
        || has_params
        || matches!(projection, Some("equirectangular" | "fisheye")))
}
fn sorted_valid_ranges(ranges: &mut [Value], duration: f64) -> Result<(), String> {
    // Decode before sorting so malformed late members reject without partial writes.
    for raw in ranges.iter() {
        let range = decode(raw)?;
        if end(range.start_time, range.duration)? > duration {
            return Err("movement extends beyond element duration".into());
        }
    }
    ranges.sort_by(|a, b| {
        // Every number was checked above; equal starts preserve stored order.
        match (a["startTime"].as_f64(), b["startTime"].as_f64()) {
            (Some(a), Some(b)) => a.total_cmp(&b),
            _ => std::cmp::Ordering::Equal,
        }
    });
    for pair in ranges.windows(2) {
        let previous = decode(&pair[0])?;
        let next = decode(&pair[1])?;
        let terminal = end(previous.start_time, previous.duration)?;
        if terminal > next.start_time {
            return Err("movement ranges overlap".into());
        }
        if terminal != next.start_time {
            continue;
        }
        for (path, keys) in &previous.channels {
            let last = time::interpolate_channel(keys, previous.curve_end)
                .ok_or("empty previous movement channel")?;
            let first = match next.channels.get(path) {
                None => last,
                Some(keys) => time::interpolate_channel(keys, next.curve_start)
                    .ok_or("empty next movement channel")?,
            };
            if !last.is_finite() || !first.is_finite() {
                return Err("movement endpoint arithmetic is not finite".into());
            }
            let angular = [".pan", ".tilt", ".roll"]
                .iter()
                .any(|suffix| path.ends_with(suffix));
            let difference = if angular {
                // Reduce before subtraction so finite extreme angles cannot overflow.
                let delta = (first.rem_euclid(360.0) - last.rem_euclid(360.0)).rem_euclid(360.0);
                delta.min(360.0 - delta)
            } else {
                (first - last).abs()
            };
            if !difference.is_finite() || difference > 1e-6 {
                return Err(format!("Adjacent movements have different endpoint poses on '{path}'; leave a gap or match their endpoints"));
            }
        }
    }
    Ok(())
}
fn set_optional_easing(target: &mut Value, field: &str, value: &Value) -> Result<(), String> {
    let map = target
        .as_object_mut()
        .ok_or("movement easing target must be an object")?;
    if value.is_null() {
        map.remove(field);
    } else {
        map.insert(field.to_owned(), value.clone());
    }
    Ok(())
}
fn patch_fov(
    raw: &mut Value,
    range: &time::FloatMovementRange,
    start: f64,
    end: f64,
    avm: bool,
) -> Result<(), String> {
    let old = raw["channels"]
        .get("panorama.fov")
        .and_then(Value::as_array);
    let keys = range
        .channels
        .get("panorama.fov")
        .cloned()
        .unwrap_or_default();
    let edited = time::set_movement_fov_endpoints(time::SetMovementFovEndpointsOptions {
        avm,
        keys,
        curve_start: range.curve_start,
        curve_end: range.curve_end,
        start_fov: start,
        end_fov: end,
    })?;
    let mut result = Vec::with_capacity(edited.len());
    for key in edited {
        // Endpoint replacement preserves the corresponding raw key's extensions;
        // untouched keys retain even their original numeric JSON representation.
        let existing = old.and_then(|keys| {
            keys.iter()
                .find(|raw| raw["time"].as_f64() == Some(key.time))
        });
        let mut value = existing
            .cloned()
            .unwrap_or_else(|| json!({"time":key.time,"value":key.value}));
        let map = value
            .as_object_mut()
            .ok_or("movement key must be an object")?;
        if existing.is_none() || key.time == range.curve_start || key.time == range.curve_end {
            map.insert("value".into(), json!(key.value));
        }
        match key.easing {
            Some(e) => {
                if existing.and_then(|v| v.get("easing")).is_none() {
                    map.insert("easing".into(), json!(e));
                }
            }
            None => {
                map.remove("easing");
            }
        }
        result.push(value);
    }
    raw.get_mut("channels")
        .and_then(Value::as_object_mut)
        .ok_or("movement channels must be an object")?
        .insert("panorama.fov".into(), Value::Array(result));
    Ok(())
}

/// Execute atomically on a cloned raw element. Document, history and scene ownership
/// intentionally remain with the caller; `media_metadata` is actual bound media data.
pub(crate) fn apply_raw_movement_edit(
    original: &Value,
    payload: &Value,
    _operation_id: &str,
    media_metadata: Option<&Value>,
) -> Result<Value, String> {
    validate_movement_edit_payload(payload)?;
    object(original, "movement element")?;
    let action = text(&payload["action"], "action")?;
    let id = text(&payload["movementId"], "movementId")?;
    let mut draft = original.clone();
    let mut ranges = take_ranges(&mut draft)?;
    if action == "remove" {
        // Removal only inspects safe identifiers, not otherwise malformed fields.
        for range in &ranges {
            text(&range["id"], "movement id")?;
        }
        let before = ranges.len();
        ranges.retain(|range| range["id"].as_str() != Some(id));
        if before == ranges.len() {
            return Err(format!(
                "Movement range '{id}' not found on element '{}'",
                payload["elementId"]
            ));
        }
    } else {
        if original["type"].as_str() != Some("video") {
            return Err("Movement authoring requires a video element".into());
        }
        let duration = timing(&original["duration"], "element duration", false)?;
        let typed: Vec<_> = ranges.iter().map(decode).collect::<Result<_, _>>()?;
        let track = time::CompiledMovementTrack::from_float_ranges(typed);
        if action == "apply-preset" {
            if !eligible(original, &ranges, media_metadata)? {
                return Err("Element is not an eligible panorama video".into());
            }
            let preset = &payload["preset"];
            if base_mode(original)? == "erp"
                || preset["params"]["panorama.mode"].as_str() == Some("erp")
            {
                return Err("Movement presets cannot be applied in ERP projection mode".into());
            }
            let raw_start = finite(&payload["startTime"], "startTime")?;
            let start = match payload["startPolicy"].as_str().unwrap_or("exact") {
                "clamp-to-element" => raw_start.min(duration - 1.0).max(0.0),
                "clamp-to-start" => raw_start.max(0.0),
                _ => timing(&payload["startTime"], "startTime", false)?,
            };
            if start >= duration {
                return Err("Movement startTime is at or beyond element duration".into());
            }
            let span = timing(&preset["duration"], "preset duration", true)?.min(duration - start);
            end(start, span)?;
            guard_channels(original, &preset["channels"])?;
            for raw in &ranges {
                let range = decode(raw)?;
                if start < end(range.start_time, range.duration)?
                    && end(start, span)? > range.start_time
                {
                    return Err(format!(
                        "Movement preset overlaps existing range '{}'",
                        raw["id"]
                    ));
                }
            }
            let mode = inherited_mode(&track, original, start)?;
            if mode == "erp" {
                return Err("Select a digital lens before adding a camera movement; ERP is not a camera view".into());
            }
            if ranges.iter().any(|range| range["id"].as_str() == Some(id)) {
                return Err(format!("Movement id '{id}' already exists"));
            }
            let mut new = json!({"id":id,"presetId":preset["id"],"label":preset["label"],"startTime":numeric(start),"duration":numeric(span),
                "curveStart":0,"curveEnd":1,"transitionEasing":[0.42,0,0.58,1],"channels":preset["channels"],"params":preset["params"]});
            new.get_mut("params")
                .and_then(Value::as_object_mut)
                .ok_or("preset params must be an object")?
                .entry("panorama.mode")
                .or_insert(json!(mode));
            let lens_mode = new["params"]["panorama.mode"]
                .as_str()
                .unwrap_or(&mode)
                .to_owned();
            for (path, default) in CAMERA {
                if lens_mode == "avm" && path == "panorama.distortion" {
                    continue;
                }
                manual(original, path)?;
                let fallback = match original
                    .get("params")
                    .and_then(Value::as_object)
                    .and_then(|params| params.get(path))
                {
                    Some(value) if value.is_number() => finite(value, path)?,
                    _ if lens_mode == "avm" && path == "panorama.fov" => 100.0,
                    _ => default,
                };
                // Manual keyed channels have already been rejected; an empty
                // ordinary channel samples exactly its base/fallback value.
                let inherited = track
                    .evaluate_at(path, start, Some(fallback))
                    .ok_or("inherited movement pose is unavailable")?;
                if !inherited.is_finite() {
                    return Err(format!("inherited '{path}' is not finite"));
                }
                let relative = preset
                    .get("relativeChannels")
                    .and_then(Value::as_array)
                    .is_some_and(|paths| paths.iter().any(|v| v.as_str() == Some(path)));
                let channel_map = new
                    .get_mut("channels")
                    .and_then(Value::as_object_mut)
                    .ok_or("preset channels must be an object")?;
                match channel_map.get_mut(path) {
                    None => {
                        channel_map.insert(
                            path.to_owned(),
                            json!([{"time":0,"value":inherited},{"time":1,"value":inherited}]),
                        );
                    }
                    Some(keys) if relative => {
                        for key in keys
                            .as_array_mut()
                            .ok_or("preset channel keys must be an array")?
                        {
                            let value = finite(&key["value"], "relative value")? + inherited;
                            if !value.is_finite() {
                                return Err("relative movement arithmetic is not finite".into());
                            }
                            key.as_object_mut()
                                .ok_or("preset key must be an object")?
                                .insert("value".into(), json!(value));
                        }
                    }
                    _ => {}
                }
            }
            ranges.push(new);
        } else {
            let index = ranges
                .iter()
                .position(|range| range["id"].as_str() == Some(id))
                .ok_or_else(|| {
                    format!(
                        "Movement range '{id}' not found on element '{}'",
                        payload["elementId"]
                    )
                })?;
            let selected = payload["timingPolicy"].as_str().unwrap_or("exact");
            let resolved = if action == "update-range" && selected != "exact" {
                let current_range = decode(&ranges[index])?;
                let start = current_range.start_time;
                let span = current_range.duration;
                let raw = signed_timing(
                    &payload[if selected == "resize-right" {
                        "duration"
                    } else {
                        "startTime"
                    }],
                    "timing proposal",
                )?;
                if selected == "nudge" {
                    Some((Some(raw.max(0.0)), None))
                } else {
                    // Stable ordering and ID filtering mirror the legacy lane, including ties.
                    let mut siblings: Vec<_> = ranges
                        .iter()
                        .filter(|range| range["id"].as_str() != Some(id))
                        .map(decode)
                        .collect::<Result<_, _>>()?;
                    siblings.sort_by(|a, b| a.start_time.total_cmp(&b.start_time));
                    let previous = siblings.iter().rev().find(|range| range.start_time < start);
                    let next = siblings.iter().find(|range| range.start_time > start);
                    let minimum = previous.map_or(0.0, |range| range.start_time + range.duration);
                    let rounded = js_round(raw);
                    match selected {
                        "move" => {
                            let maximum = next.map_or(duration, |range| range.start_time) - span;
                            Some((Some(rounded.min(maximum).max(minimum)), None))
                        }
                        "resize-left" => {
                            let fixed_end = start + span;
                            let resolved_start = rounded.min(fixed_end - 12000.0).max(minimum);
                            Some((Some(resolved_start), Some(fixed_end - resolved_start)))
                        }
                        "resize-right" => {
                            let maximum = next.map_or(duration, |range| range.start_time) - start;
                            Some((None, Some(rounded.min(maximum).max(12000.0))))
                        }
                        _ => return Err("unsupported timingPolicy".into()),
                    }
                }
            } else {
                None
            };
            let current = ranges.get_mut(index).ok_or("movement target disappeared")?;
            let range = decode(current)?;
            match action {
                "update-range" => {
                    if let Some((start, duration)) = resolved {
                        let map = current
                            .as_object_mut()
                            .ok_or("movement must be an object")?;
                        if let Some(start) = start {
                            map.insert("startTime".into(), numeric(start));
                        }
                        if let Some(duration) = duration {
                            map.insert("duration".into(), numeric(duration));
                        }
                    } else {
                        for field in ["startTime", "duration"] {
                            if let Some(value) = payload.get(field) {
                                let number = timing(value, field, field == "duration")?;
                                current
                                    .as_object_mut()
                                    .ok_or("movement must be an object")?
                                    .insert(field.into(), numeric(number));
                            }
                        }
                    }
                }
                "set-transition-easing" => {
                    set_optional_easing(current, "transitionEasing", &payload["easing"])?
                }
                "set-channel-curve" => {
                    guard_channels(original, &current["channels"])?;
                    let path = text(&payload["propertyPath"], "propertyPath")?;
                    let index = timing(&payload["segmentIndex"], "segmentIndex", false)?;
                    let keys = current
                        .get_mut("channels")
                        .and_then(Value::as_object_mut)
                        .and_then(|map| map.get_mut(path))
                        .and_then(Value::as_array_mut)
                        .ok_or_else(|| format!("movement channel '{path}' not found"))?;
                    if index >= keys.len().saturating_sub(1) as f64 {
                        return Err("segmentIndex does not identify a movement segment".into());
                    }
                    let key = keys
                        .get_mut(index as usize)
                        .ok_or("movement segment not found")?;
                    set_optional_easing(key, "easing", &payload["easing"])?;
                }
                "set-fov-endpoints" => {
                    let mode = inherited_mode(&track, original, range.start_time)?;
                    if mode == "erp" {
                        return Err(
                            "FOV editing requires a reframed panorama projection, not ERP".into(),
                        );
                    }
                    if mode == "avm"
                        && (finite(&payload["startFov"], "startFov")? > 180.0
                            || finite(&payload["endFov"], "endFov")? > 180.0)
                    {
                        return Err("AVM FOV endpoints must not exceed 180 degrees".into());
                    }
                    patch_fov(
                        current,
                        &range,
                        finite(&payload["startFov"], "startFov")?,
                        finite(&payload["endFov"], "endFov")?,
                        mode == "avm",
                    )?;
                    guard_channels(original, &current["channels"])?;
                }
                _ => return Err("unsupported movement action".into()),
            }
        }
        sorted_valid_ranges(&mut ranges, duration)?;
    }
    let map = draft
        .as_object_mut()
        .ok_or("movement element must be an object")?;
    if ranges.is_empty() {
        map.remove("movements");
    } else {
        map.insert("movements".into(), Value::Array(ranges));
    }
    Ok(draft)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn payload(action: Value) -> Value {
        let mut value = json!({"payloadVersion":1,"sourceTrackId":"main","elementId":"video"});
        value
            .as_object_mut()
            .unwrap()
            .extend(action.as_object().unwrap().clone());
        value
    }
    fn range() -> Value {
        json!({"id":"m","presetId":"preset","label":"Camera","startTime":1.25,"duration":2.5,
            "curveStart":0.25,"curveEnd":0.75,"transitionEasing":[0.42,0,0.58,1],
            "channels":{"panorama.pan":[{"time":0,"value":0,"opaque":{"key":true}},{"time":1,"value":40}]},
            "params":{"panorama.mode":"little-planet"},"opaque":{"range":[1,null]}})
    }
    fn element() -> Value {
        json!({"id":"video","type":"video","mediaId":"media","duration":20,
            "params":{"panorama.mode":"little-planet"},"movements":[range()],"opaque":{"element":true}})
    }
    fn edit(original: &Value, action: Value) -> Result<Value, String> {
        apply_raw_movement_edit(original, &payload(action), "operation", None)
    }
    #[test]
    fn ui_timing_policies_preserve_raw_ranges_and_legacy_caps() {
        let mut original = element();
        original["duration"] = json!(100000);
        let mut current = range();
        current["startTime"] = json!(30000.25);
        current["duration"] = json!(20000.5);
        let mut previous = range();
        previous["id"] = json!("prev");
        previous["startTime"] = json!(1000.25);
        previous["duration"] = json!(10000.5);
        previous["channels"]["panorama.pan"][0]["value"] = json!(10);
        previous["channels"]["panorama.pan"][1]["value"] = json!(10);
        let mut next = range();
        next["id"] = json!("next");
        next["startTime"] = json!(70000.25);
        next["duration"] = json!(10000);
        next["channels"]["panorama.pan"][0]["value"] = json!(30);
        next["channels"]["panorama.pan"][1]["value"] = json!(30);
        original["movements"] = json!([next, current, previous]);
        for (policy, field, proposal, start, duration) in [
            ("move", "startTime", -10.0, 11000.75, 20000.5),
            ("move", "startTime", 99999.0, 49999.75, 20000.5),
            ("resize-left", "startTime", -10.0, 11000.75, 39000.0),
            ("resize-left", "startTime", 99999.0, 38000.75, 12000.0),
            ("resize-right", "duration", 99999.0, 30000.25, 40000.0),
            ("resize-right", "duration", -10.0, 30000.25, 12000.0),
        ] {
            let mut action =
                json!({"action":"update-range","movementId":"m","timingPolicy":policy});
            action[field] = json!(proposal);
            let result = edit(&original, action).unwrap();
            let actual = result["movements"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == "m")
                .unwrap();
            let mut expected = original["movements"][1].clone();
            expected["startTime"] = numeric(start);
            expected["duration"] = numeric(duration);
            assert_eq!(actual, &expected);
        }
        let mut solo = element();
        let result = edit(&solo, json!({"action":"update-range","movementId":"m","timingPolicy":"nudge","startTime":-0.5})).unwrap();
        assert_eq!(result["movements"][0]["startTime"], json!(0));
        assert!(edit(
            &solo,
            json!({"action":"update-range","movementId":"m","timingPolicy":"nudge","startTime":30})
        )
        .is_err());
        let fractional = edit(&solo, json!({"action":"update-range","movementId":"m","timingPolicy":"nudge","startTime":4.25})).unwrap();
        assert_eq!(fractional["movements"][0]["startTime"], json!(4.25));
        for (proposal, expected) in [(-100.0, 0.0), (100.0, 17.5), (4.5, 5.0)] {
            let result = edit(&solo, json!({"action":"update-range","movementId":"m","timingPolicy":"move","startTime":proposal})).unwrap();
            assert_eq!(result["movements"][0]["startTime"], numeric(expected));
        }
        assert!(edit(&solo, json!({"action":"update-range","movementId":"m","timingPolicy":"resize-right","duration":-1})).is_err());
        solo["movements"][0]["startTime"] = json!(1.25);
        let before = solo.clone();
        solo["movements"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"late","duration":null}));
        let invalid = solo.clone();
        assert!(edit(
            &solo,
            json!({"action":"update-range","movementId":"m","timingPolicy":"move","startTime":0})
        )
        .is_err());
        assert_eq!(solo, invalid);
        assert_eq!(before["movements"][0], solo["movements"][0]);
    }

    #[test]
    fn preset_start_policies_are_explicit_and_schema_is_conditional() {
        let mut original = element();
        original.as_object_mut().unwrap().remove("movements");
        for (raw, policy, expected) in [
            (-3.5, "clamp-to-start", 0.0),
            (-3.5, "clamp-to-element", 0.0),
            (30.0, "clamp-to-element", 19.0),
        ] {
            let mut action = preset(raw);
            assert!(edit(&original, action.clone()).is_err());
            let mut exact = action.clone();
            exact["startPolicy"] = json!("exact");
            assert!(edit(&original, exact).is_err());
            action["startPolicy"] = json!(policy);
            assert_eq!(
                edit(&original, action).unwrap()["movements"][0]["startTime"],
                numeric(expected)
            );
        }
        let mut after = preset(30.0);
        after["startPolicy"] = json!("clamp-to-start");
        assert!(edit(&original, after).is_err());
        for action in [
            json!({"action":"update-range","movementId":"m","timingPolicy":null,"startTime":0}),
            json!({"action":"update-range","movementId":"m","timingPolicy":"move","startTime":0,"duration":1}),
            json!({"action":"update-range","movementId":"m","timingPolicy":"resize-right","startTime":0,"duration":1}),
            json!({"action":"update-range","movementId":"m","timingPolicy":"unknown","startTime":0}),
            json!({"action":"remove","movementId":"m","startPolicy":"exact"}),
            json!({"action":"update-range","movementId":"m","timingPolicy":"move","duration":1}),
            json!({"action":"update-range","movementId":"m","timingPolicy":"resize-left","startTime":null}),
            json!({"action":"apply-preset","movementId":"m","startPolicy":null,"startTime":0,"preset":{}}),
        ] {
            assert!(validate_movement_edit_payload(&payload(action)).is_err());
        }
        assert_eq!(js_round(MAX_SAFE), MAX_SAFE);
        assert_eq!(js_round(-MAX_SAFE), -MAX_SAFE);
        assert_eq!(js_round(-1.5), -1.0);
        assert_eq!(js_round(-0.5).to_bits(), 0.0_f64.to_bits());
    }
    #[test]
    fn timing_full_raw_oracle_preserves_window_keys_and_fractional_storage() {
        let original = element();
        let mut expected = original.clone();
        expected["movements"][0]["startTime"] = json!(4.5);
        expected["movements"][0]["duration"] = json!(3);
        assert_eq!(
            edit(
                &original,
                json!({"action":"update-range","movementId":"m","startTime":4.5,"duration":3})
            )
            .unwrap(),
            expected
        );
        assert_eq!(original["movements"][0], range());
    }
    #[test]
    fn channel_curve_full_raw_oracle_changes_only_owned_easing() {
        let original = element();
        let mut expected = original.clone();
        expected["movements"][0]["channels"]["panorama.pan"][0]["easing"] =
            json!([0.1, -2, 0.9, 3]);
        assert_eq!(edit(&original,json!({"action":"set-channel-curve","movementId":"m","propertyPath":"panorama.pan","segmentIndex":0,"easing":[0.1,-2,0.9,3]})).unwrap(),expected);
        let cleared = edit(&expected,json!({"action":"set-channel-curve","movementId":"m","propertyPath":"panorama.pan","segmentIndex":0,"easing":null})).unwrap();
        assert_eq!(cleared, original);
    }
    #[test]
    fn transition_full_raw_oracle_and_clear() {
        let original = element();
        let mut expected = original.clone();
        expected["movements"][0]["transitionEasing"] = json!([0, 0, 1, 1]);
        assert_eq!(
            edit(
                &original,
                json!({"action":"set-transition-easing","movementId":"m","easing":[0,0,1,1]})
            )
            .unwrap(),
            expected
        );
        expected["movements"][0]
            .as_object_mut()
            .unwrap()
            .remove("transitionEasing");
        assert_eq!(
            edit(
                &original,
                json!({"action":"set-transition-easing","movementId":"m","easing":null})
            )
            .unwrap(),
            expected
        );
    }
    #[test]
    fn remove_full_raw_oracle_is_permissive_and_removes_all_duplicate_ids() {
        let mut original = element();
        original["type"] = json!("future");
        original["movements"] =
            json!([{"id":"m","broken":true},{"id":"keep","opaque":true},{"id":"m"}]);
        let mut expected = original.clone();
        expected["movements"] = json!([{"id":"keep","opaque":true}]);
        assert_eq!(
            edit(&original, json!({"action":"remove","movementId":"m"})).unwrap(),
            expected
        );
        expected.as_object_mut().unwrap().remove("movements");
        assert_eq!(
            edit(
                &edit(&original, json!({"action":"remove","movementId":"m"})).unwrap(),
                json!({"action":"remove","movementId":"keep"})
            )
            .unwrap(),
            expected
        );
    }
    #[test]
    fn fov_full_raw_oracle_retains_key_metadata_and_visible_window() {
        let mut original = element();
        original["movements"][0]["channels"]["panorama.fov"] = json!([
            {"time":0,"value":80,"opaque":"left"},
            {"time":0.25,"value":90,"opaque":"start","easing":[0,0,1,1]},
            {"time":0.5,"value":100,"opaque":"middle"},
            {"time":0.75,"value":110,"opaque":"end","easing":[0,0,1,1]},
            {"time":1,"value":120,"opaque":"right"}]);
        let mut expected = original.clone();
        expected["movements"][0]["channels"]["panorama.fov"][1]["value"] = json!(70.0);
        expected["movements"][0]["channels"]["panorama.fov"][3]["value"] = json!(130.0);
        expected["movements"][0]["channels"]["panorama.fov"][3]
            .as_object_mut()
            .unwrap()
            .remove("easing");
        assert_eq!(
            edit(
                &original,
                json!({"action":"set-fov-endpoints","movementId":"m","startFov":70,"endFov":130})
            )
            .unwrap(),
            expected
        );
    }
    #[test]
    fn preset_full_raw_oracle_uses_native_defaults_and_relative_pose() {
        let mut original = element();
        original.as_object_mut().unwrap().remove("movements");
        original["params"]["panorama.pan"] = json!(720);
        let action = json!({"action":"apply-preset","movementId":"new","startTime":18.5,
            "preset":{"id":"p","label":"Turn","duration":10,"channels":{"panorama.pan":[{"time":0,"value":0},{"time":1,"value":90}]},"params":{},"relativeChannels":["panorama.pan"]}});
        let mut expected = original.clone();
        expected["movements"] = json!([{"id":"new","presetId":"p","label":"Turn","startTime":18.5,"duration":1.5,"curveStart":0,"curveEnd":1,"transitionEasing":[0.42,0,0.58,1],
            "params":{"panorama.mode":"little-planet"},"channels":{
            "panorama.pan":[{"time":0,"value":720.0},{"time":1,"value":810.0}],
            "panorama.fov":[{"time":0,"value":142.39687295379153},{"time":1,"value":142.39687295379153}],
            "panorama.distortion":[{"time":0,"value":0.6},{"time":1,"value":0.6}],
            "panorama.tilt":[{"time":0,"value":0.0},{"time":1,"value":0.0}],
            "panorama.roll":[{"time":0,"value":0.0},{"time":1,"value":0.0}]}}]);
        assert_eq!(edit(&original, action).unwrap(), expected);
    }

    fn preset(at: f64) -> Value {
        json!({"action":"apply-preset","movementId":"new","startTime":at,"preset":{
            "id":"p","label":"Camera","duration":1,"channels":{"panorama.pan":[{"time":0,"value":0},{"time":1,"value":0}]},
            "relativeChannels":["panorama.pan"],"params":{}}})
    }
    #[test]
    fn relative_inheritance_observes_leading_gap_trailing_and_sparse_holds() {
        let mut original = element();
        let mut first = range();
        first["startTime"] = json!(2);
        first["duration"] = json!(2);
        first["curveStart"] = json!(0);
        first["curveEnd"] = json!(1);
        first["channels"] = json!({"panorama.pan":[{"time":0,"value":10},{"time":1,"value":20}],"panorama.roll":[{"time":0,"value":5}]});
        first["transitionEasing"] = json!([0, 0, 1, 1]);
        let mut next = first.clone();
        next["id"] = json!("other");
        next["startTime"] = json!(10);
        next["channels"] = json!({"panorama.pan":[{"time":0,"value":80},{"time":1,"value":100}]});
        original["movements"] = json!([first, next]);
        for (at, expected_pan) in [(0.0, 10.0), (7.0, 50.0), (15.0, 100.0)] {
            let result = edit(&original, preset(at)).unwrap();
            let movement = result["movements"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["id"] == "new")
                .unwrap();
            assert_eq!(
                movement["channels"]["panorama.pan"],
                json!([{"time":0,"value":expected_pan},{"time":1,"value":expected_pan}])
            );
            assert_eq!(
                movement["channels"]["panorama.roll"],
                json!([{"time":0,"value":5.0},{"time":1,"value":5.0}])
            );
        }
    }
    #[test]
    fn eligibility_comes_only_from_actual_element_or_bound_media_metadata() {
        let mut original = element();
        original.as_object_mut().unwrap().remove("movements");
        original["params"] = json!({});
        let p = payload(preset(0.0));
        assert!(apply_raw_movement_edit(&original, &p, "op", None).is_err());
        let metadata =
            json!({"name":"pano.mp4","type":"video","panoramic":{"projection":"equirectangular"}});
        assert!(apply_raw_movement_edit(&original, &p, "op", Some(&metadata)).is_ok());
        let mut forged = p.clone();
        forged["eligible"] = json!(true);
        assert!(validate_movement_edit_payload(&forged).is_err());
        assert!(apply_raw_movement_edit(
            &original,
            &p,
            "op",
            Some(&json!({"panoramic":{"projection":"flat"}}))
        )
        .is_err());
    }
    #[test]
    fn erp_and_manual_channel_rules_preserve_timing_only_edits() {
        let mut original = element();
        original["animations"] = json!({"panorama.pan":{"keys":[{"id":"manual","time":0,"value":0,"interpolation":"linear"}]}});
        assert!(edit(&original, preset(8.0)).is_err());
        assert!(edit(&original,json!({"action":"set-channel-curve","movementId":"m","propertyPath":"panorama.pan","segmentIndex":0,"easing":null})).is_err());
        assert!(edit(
            &original,
            json!({"action":"set-fov-endpoints","movementId":"m","startFov":80,"endFov":100})
        )
        .is_err());
        assert!(edit(
            &original,
            json!({"action":"update-range","movementId":"m","duration":3})
        )
        .is_ok());
        assert!(edit(
            &original,
            json!({"action":"set-transition-easing","movementId":"m","easing":null})
        )
        .is_ok());
        original.as_object_mut().unwrap().remove("animations");
        original["movements"][0]["params"]["panorama.mode"] = json!("erp");
        assert!(edit(&original, preset(8.0)).is_err());
        assert!(edit(
            &original,
            json!({"action":"set-fov-endpoints","movementId":"m","startFov":80,"endFov":100})
        )
        .is_err());
        original["movements"][0]["params"]["panorama.mode"] = json!("little-planet");
        original["params"]["panorama.mode"] = json!("erp");
        assert!(edit(&original, preset(8.0)).is_err());
    }
    #[test]
    fn avm_movement_fov_endpoints_use_the_reframed_camera_limit() {
        let mut original = element();
        original["params"]["panorama.mode"] = json!("avm");
        original["movements"][0]["params"]["panorama.mode"] = json!("avm");
        original["movements"][0]["channels"] =
            json!({"panorama.fov":[{"time":0,"value":100},{"time":1,"value":120}]});
        let updated = edit(
            &original,
            json!({"action":"set-fov-endpoints","movementId":"m","startFov":100,"endFov":180}),
        )
        .unwrap();
        assert_eq!(
            updated["movements"][0]["channels"]["panorama.fov"][2],
            json!({"time":0.75,"value":180.0})
        );

        assert!(edit(
            &original,
            json!({"action":"set-fov-endpoints","movementId":"m","startFov":100,"endFov":181})
        )
        .unwrap_err()
        .contains("180"));
    }
    #[test]
    fn touching_angular_joins_use_full_turn_equivalence_but_positive_overlap_rejects() {
        let mut original = element();
        let mut first = range();
        first["startTime"] = json!(0);
        first["duration"] = json!(2);
        first["channels"] = json!({"panorama.pan":[{"time":0,"value":720}]});
        let mut second = first.clone();
        second["id"] = json!("next");
        second["startTime"] = json!(2);
        second["channels"] = json!({"panorama.pan":[{"time":0,"value":-360}]});
        original["movements"] = json!([first, second]);
        assert!(edit(
            &original,
            json!({"action":"set-transition-easing","movementId":"m","easing":null})
        )
        .is_ok());
        assert!(edit(
            &original,
            json!({"action":"update-range","movementId":"next","startTime":1.9999999})
        )
        .is_err());
        original["movements"][1]["channels"]["panorama.pan"][0]["value"] = json!(-359.99);
        assert!(edit(
            &original,
            json!({"action":"set-transition-easing","movementId":"m","easing":null})
        )
        .is_err());
    }
    #[test]
    fn first_duplicate_only_updates_and_late_invalid_member_is_atomic() {
        let mut original = element();
        let mut second = range();
        second["startTime"] = json!(10);
        original["movements"].as_array_mut().unwrap().push(second);
        let mut expected = original.clone();
        expected["movements"][0]["duration"] = json!(3);
        assert_eq!(
            edit(
                &original,
                json!({"action":"update-range","movementId":"m","duration":3})
            )
            .unwrap(),
            expected
        );
        original["movements"][1]["channels"]["panorama.pan"][1]["time"] = json!(0);
        let before = original.clone();
        assert!(edit(
            &original,
            json!({"action":"update-range","movementId":"m","duration":3})
        )
        .is_err());
        assert_eq!(original, before);
        assert!(edit(
            &element(),
            json!({"action":"remove","movementId":"missing"})
        )
        .unwrap_err()
        .contains("missing"));
    }
    #[test]
    fn safe_fractional_arithmetic_extremes_and_strict_nested_payloads() {
        let mut original = element();
        original["duration"] = json!(9_007_199_254_740_991_i64);
        assert!(edit(&original,json!({"action":"update-range","movementId":"m","startTime":9_007_199_254_740_990_i64,"duration":2})).is_err());
        assert!(edit(&original,json!({"action":"update-range","movementId":"m","startTime":9_007_199_254_740_990_i64,"duration":0.1})).is_err());
        for invalid in [
            json!({"action":"update-range","movementId":"m"}),
            json!({"action":"update-range","movementId":"m","duration":0}),
            json!({"action":"set-channel-curve","movementId":"m","propertyPath":"panorama.pan","segmentIndex":0.5,"easing":null}),
            json!({"action":"set-channel-curve","movementId":"m","propertyPath":"panorama.pan","segmentIndex":1,"easing":null}),
            json!({"action":"set-transition-easing","movementId":"m","easing":[-0.1,0,1,1]}),
        ] {
            assert!(edit(&original, invalid).is_err());
        }
        for field in ["preview", "thumbnail", "eligible"] {
            let mut p = payload(preset(0.0));
            p["preset"][field] = json!(true);
            assert!(validate_movement_edit_payload(&p).is_err());
        }
        let mut p = payload(preset(0.0));
        p["preset"]["channels"]["panorama.pan"][0]["opaque"] = json!(true);
        assert!(validate_movement_edit_payload(&p).is_err());
        p["preset"]["channels"]["panorama.pan"][0]
            .as_object_mut()
            .unwrap()
            .remove("opaque");
        p["preset"]["params"]["pixels"] = json!(4);
        assert!(validate_movement_edit_payload(&p).is_err());
        p["preset"]["params"] = json!({"nativeHandle":4});
        assert!(validate_movement_edit_payload(&p).is_err());
    }

    #[test]
    fn relative_arithmetic_rejects_nonfinite_sum_without_mutating_source() {
        let mut original = element();
        original.as_object_mut().unwrap().remove("movements");
        original["params"]["panorama.pan"] = json!(1e308);
        let mut action = preset(0.0);
        action["preset"]["channels"]["panorama.pan"][0]["value"] = json!(1e308);
        action["preset"]["channels"]["panorama.pan"][1]["value"] = json!(1e308);
        let before = original.clone();
        assert!(edit(&original, action).unwrap_err().contains("arithmetic"));
        assert_eq!(original, before);
    }
    #[test]
    fn fov_missing_boundary_insertion_full_raw_oracle_keeps_outside_metadata() {
        let mut original = element();
        original["movements"][0]["channels"]["panorama.fov"] = json!([
            {"time":0,"value":80,"easing":[0,0,1,1],"opaque":"before"},
            {"time":1,"value":120,"opaque":"after"}]);
        let mut expected = original.clone();
        expected["movements"][0]["channels"]["panorama.fov"] = json!([
            {"time":0,"value":80,"easing":[0,0,1,1],"opaque":"before"},
            {"time":0.25,"value":70.0,"easing":[0.0,0.0,1.0,1.0]},
            {"time":0.75,"value":130.0},
            {"time":1,"value":120,"opaque":"after"}]);
        assert_eq!(
            edit(
                &original,
                json!({"action":"set-fov-endpoints","movementId":"m","startFov":70,"endFov":130})
            )
            .unwrap(),
            expected
        );
    }
    #[test]
    fn removal_safely_rejects_unidentifiable_members_and_keeps_valid_opaque_members() {
        let mut original = element();
        original["movements"] = json!([{"id":"m"},null]);
        let before = original.clone();
        assert!(edit(&original, json!({"action":"remove","movementId":"m"})).is_err());
        assert_eq!(original, before);
    }
    #[test]
    fn absent_next_channel_inherits_touching_pose_and_erp_preset_cannot_override_lens() {
        let mut original = element();
        let mut next = range();
        next["id"] = json!("next");
        next["startTime"] = json!(3.75);
        next["channels"] = json!({"panorama.fov":[{"time":0,"value":120}]});
        original["movements"].as_array_mut().unwrap().push(next);
        let mut expected = original.clone();
        expected["movements"][0]
            .as_object_mut()
            .unwrap()
            .remove("transitionEasing");
        assert_eq!(
            edit(
                &original,
                json!({"action":"set-transition-easing","movementId":"m","easing":null})
            )
            .unwrap(),
            expected
        );
        let mut action = preset(10.0);
        action["preset"]["params"]["panorama.mode"] = json!("erp");
        assert!(edit(&original, action).unwrap_err().contains("ERP"));
    }

    #[test]
    fn empty_preset_label_and_channels_inherit_full_pose_with_ignored_relative_entries() {
        let mut original = element();
        original.as_object_mut().unwrap().remove("movements");
        original["params"]["panorama.pan"] = json!(720);
        let mut action = preset(0.0);
        action["preset"]["label"] = json!("");
        action["preset"]["channels"] = json!({});
        action["preset"]["relativeChannels"] =
            json!(["panorama.pan", "panorama.pan", "unknown.channel"]);
        let mut expected = original.clone();
        expected["movements"] = json!([{
            "id":"new","presetId":"p","label":"","startTime":0,"duration":1,
            "curveStart":0,"curveEnd":1,"transitionEasing":[0.42,0,0.58,1],
            "params":{"panorama.mode":"little-planet"},
            "channels":{
                "panorama.fov":[{"time":0,"value":142.39687295379153},{"time":1,"value":142.39687295379153}],
                "panorama.distortion":[{"time":0,"value":0.6},{"time":1,"value":0.6}],
                "panorama.pan":[{"time":0,"value":720.0},{"time":1,"value":720.0}],
                "panorama.tilt":[{"time":0,"value":0.0},{"time":1,"value":0.0}],
                "panorama.roll":[{"time":0,"value":0.0},{"time":1,"value":0.0}]
            }
        }]);
        assert_eq!(edit(&original, action).unwrap(), expected);
    }
}
