//! Atomic data-level speed authoring. The shared retime owner alone enforces
//! duration-dependent animation and movement changes after the desired edit.

use std::collections::HashSet;

use serde_json::{json, Map, Value};

use crate::{apply_raw_retime_update, compile_raw_retime, normalize_raw_retime};

const MAX_SAFE_TICK: f64 = 9_007_199_254_740_991.0;

fn object<'a>(value: &'a Value, name: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("{name} must be an object"))
}

fn fields(value: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    for field in value.keys() {
        if !allowed.contains(&field.as_str()) {
            return Err(format!("unknown retime edit field: {field}"));
        }
    }
    Ok(())
}

fn nonempty<'a>(value: &'a Value, field: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{field} must be a non-empty string"))
}

fn finite(value: &Value, field: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or_else(|| format!("{field} must be a finite number"))
}

fn tick(value: &Value, field: &str) -> Result<i64, String> {
    let value = finite(value, field)?;
    if value.fract() != 0.0 || value.abs() > MAX_SAFE_TICK {
        return Err(format!("{field} must be a safe integer"));
    }
    Ok(value as i64)
}

fn unsigned_tick(value: &Value, field: &str) -> Result<f64, String> {
    let value = tick(value, field)?;
    if value < 0 {
        return Err(format!("{field} must be a non-negative safe integer"));
    }
    Ok(value as f64)
}

fn boolean(value: &Value, field: &str) -> Result<(), String> {
    if !value.is_boolean() {
        return Err(format!("{field} must be a boolean"));
    }
    Ok(())
}

fn choice(value: &Value, field: &str, allowed: &[&str]) -> Result<(), String> {
    if !value.as_str().is_some_and(|value| allowed.contains(&value)) {
        return Err(format!("invalid retime {field}"));
    }
    Ok(())
}

fn local_proposal(value: &Value) -> Result<(), String> {
    tick(&value["time"], "time")?;
    if let Some(source) = value.get("sourceTime") {
        tick(source, "sourceTime")?;
    }
    Ok(())
}

/// Strict public payload vocabulary, shared with the outer protocol boundary.
pub fn validate_retime_edit_payload(payload: &Value) -> Result<(), String> {
    crate::assert_no_pixel_payload(payload).map_err(|error| error.to_string())?;
    let raw = object(payload, "retime edit payload")?;
    if payload["payloadVersion"].as_u64() != Some(1) {
        return Err("payloadVersion must be 1".into());
    }
    nonempty(&payload["sourceTrackId"], "sourceTrackId")?;
    nonempty(&payload["elementId"], "elementId")?;
    let action = nonempty(&payload["action"], "action")?;
    let extra: &[&str] = match action {
        "set-constant" => &["rate", "maintainPitch"],
        "set-pitch" => &["maintainPitch"],
        "clear" => &[],
        "upsert-point" => &["time", "value", "keyframeId", "interpolation", "sourceTime"],
        "remove-points" => &["keyframeIds", "sampleTime"],
        "move-points" => &["moves"],
        "curve" => &["keyframeId", "patch", "handleTimeDomain"],
        _ => return Err("unknown retime edit action".into()),
    };
    if let Some(ripple) = raw.get("ripple") {
        choice(ripple, "ripple", &["close", "leave"])?;
    }
    let common = [
        "payloadVersion",
        "sourceTrackId",
        "elementId",
        "action",
        "ripple",
    ];
    for field in raw.keys() {
        if !common.contains(&field.as_str()) && !extra.contains(&field.as_str()) {
            return Err(format!("unknown retime edit field: {field}"));
        }
    }
    match action {
        "set-constant" => {
            finite(&payload["rate"], "rate")?;
            if let Some(pitch) = raw.get("maintainPitch") {
                boolean(pitch, "maintainPitch")?;
            }
        }
        "set-pitch" => boolean(&payload["maintainPitch"], "maintainPitch")?,
        "clear" => {}
        "upsert-point" => {
            local_proposal(payload)?;
            finite(&payload["value"], "value")?;
            nonempty(&payload["keyframeId"], "keyframeId")?;
            if let Some(interpolation) = raw.get("interpolation") {
                choice(
                    interpolation,
                    "interpolation",
                    &["linear", "hold", "bezier"],
                )?;
            }
        }
        "remove-points" => {
            let ids = payload["keyframeIds"]
                .as_array()
                .filter(|ids| !ids.is_empty())
                .ok_or("keyframeIds must be a non-empty array")?;
            for id in ids {
                nonempty(id, "keyframeId")?;
            }
            tick(&payload["sampleTime"], "sampleTime")?;
        }
        "move-points" => {
            let moves = payload["moves"]
                .as_array()
                .filter(|moves| !moves.is_empty())
                .ok_or("moves must be a non-empty array")?;
            let mut ids = HashSet::with_capacity(moves.len());
            for movement in moves {
                fields(
                    object(movement, "move")?,
                    &["keyframeId", "time", "sourceTime"],
                )?;
                let id = nonempty(&movement["keyframeId"], "keyframeId")?;
                if !ids.insert(id) {
                    return Err(format!("duplicate requested retime point id {id}"));
                }
                local_proposal(movement)?;
            }
        }
        "curve" => {
            nonempty(&payload["keyframeId"], "keyframeId")?;
            choice(
                &payload["handleTimeDomain"],
                "handleTimeDomain",
                &["source", "clip"],
            )?;
            validate_curve_patch(&payload["patch"])?;
        }
        _ => unreachable!(),
    }
    Ok(())
}

fn normalized_rate(rate: f64) -> f64 {
    if rate <= 0.0 {
        1.0
    } else {
        rate.clamp(time::MIN_RETIME_RATE, time::MAX_RETIME_RATE)
    }
}

/// JavaScript Math.round ties toward positive infinity, including negative dt.
fn rounded_tick(value: f64, field: &str) -> Result<i64, String> {
    if !value.is_finite() || value.abs() > MAX_SAFE_TICK {
        return Err(format!("{field} exceeds the safe tick range"));
    }
    let floor = value.floor();
    let rounded = if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    };
    Ok(rounded as i64)
}

struct OriginalMapping {
    compiled: time::CompiledRetime,
    duration: f64,
    trim_start: f64,
    source_end: f64,
}

impl OriginalMapping {
    fn projected(&self, point: &Value) -> Result<Option<i64>, String> {
        let source = finite(&point["sourceTime"], "retime sourceTime")?;
        if source < self.trim_start || source > self.source_end + 0.5 {
            return Ok(None);
        }
        rounded_tick(
            self.compiled
                .source_to_clip(source - self.trim_start, self.trim_start, 1.0),
            "projected retime time",
        )
        .map(Some)
    }

    fn anchor(&self, proposal: &Value, points: &[Value], id: &str) -> Result<i64, String> {
        if let Some(source) = proposal.get("sourceTime") {
            return tick(source, "sourceTime");
        }
        let bounded = finite(&proposal["time"], "time")?.clamp(0.0, self.duration);
        for point in points {
            if point["id"].as_str() == Some(id) && self.projected(point)? == Some(bounded as i64) {
                return tick(&point["sourceTime"], "retime sourceTime");
            }
        }
        rounded_tick(
            self.trim_start + self.compiled.clip_to_source(bounded, self.trim_start, 1.0),
            "retime sourceTime",
        )
    }
}

fn missing(id: &str) -> String {
    format!("retime point not found: {id}")
}

fn constant(config: &mut Map<String, Value>, rate: f64) {
    config.remove("mode");
    config.remove("points");
    config.insert("rate".into(), json!(normalized_rate(rate)));
}

fn validate_curve_patch(value: &Value) -> Result<(), String> {
    let patch = object(value, "patch")?;
    if patch.is_empty() {
        return Err("retime curve patch must not be empty".into());
    }
    fields(
        patch,
        &["leftHandle", "rightHandle", "segmentToNext", "tangentMode"],
    )?;
    for side in ["leftHandle", "rightHandle"] {
        if let Some(handle) = patch.get(side).filter(|handle| !handle.is_null()) {
            fields(object(handle, side)?, &["dt", "dv"])?;
            let dt = tick(&handle["dt"], "handle dt")?;
            finite(&handle["dv"], "handle dv")?;
            if (side == "leftHandle" && dt > 0) || (side == "rightHandle" && dt < 0) {
                return Err(format!("retime {side} dt has the wrong direction"));
            }
        }
    }
    if let Some(segment) = patch.get("segmentToNext") {
        choice(segment, "segmentToNext", &["step", "linear", "bezier"])?;
    }
    if let Some(tangent) = patch.get("tangentMode") {
        choice(
            tangent,
            "tangentMode",
            &["auto", "aligned", "broken", "flat"],
        )?;
    }
    Ok(())
}

fn apply_curve_patch(
    point: &mut Map<String, Value>,
    patch: &Map<String, Value>,
    clip_mapping: Option<&OriginalMapping>,
) -> Result<(), String> {
    let rate = finite(&point["rate"], "retime point rate")?;
    for (field, value) in patch {
        if matches!(field.as_str(), "leftHandle" | "rightHandle") {
            if value.is_null() {
                point.remove(field);
                continue;
            }
            let dt = tick(&value["dt"], "handle dt")?;
            let dt = if let Some(mapping) = clip_mapping {
                let source = finite(&point["sourceTime"], "retime sourceTime")?;
                let clip = mapping.compiled.source_to_clip(
                    source - mapping.trim_start,
                    mapping.trim_start,
                    1.0,
                );
                let target = clip + dt as f64;
                if !target.is_finite() || target.abs() > MAX_SAFE_TICK {
                    return Err("retime handle clip time exceeds the safe tick range".into());
                }
                rounded_tick(
                    mapping.trim_start
                        + mapping
                            .compiled
                            .clip_to_source(target, mapping.trim_start, 1.0)
                        - source,
                    "retime handle dt",
                )?
            } else {
                dt
            };
            let dv = finite(&value["dv"], "handle dv")?
                .clamp(time::MIN_RETIME_RATE - rate, time::MAX_RETIME_RATE - rate);
            let mut handle = point
                .get(field)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            handle.insert("dt".into(), json!(dt));
            handle.insert("dv".into(), json!(dv));
            point.insert(field.clone(), Value::Object(handle));
        } else {
            point.insert(field.clone(), value.clone());
        }
    }
    Ok(())
}

fn validate_point_upsert(value: &Value) -> Result<(), String> {
    let raw = object(value, "upsert point")?;
    let common = ["payloadVersion", "sourceTrackId", "elementId", "action"];
    fields(
        raw,
        &[
            "payloadVersion",
            "sourceTrackId",
            "elementId",
            "action",
            "ripple",
            "time",
            "value",
            "keyframeId",
            "interpolation",
            "sourceTime",
            "curvePatches",
        ],
    )?;
    let common_count = common
        .iter()
        .filter(|field| raw.contains_key(**field))
        .count();
    if common_count != 0 || raw.contains_key("ripple") {
        if common_count != common.len() {
            return Err("upsert point common payload fields must be complete".into());
        }
        if value["action"].as_str() != Some("upsert-point") {
            return Err("upsert point action must be upsert-point".into());
        }
        validate_retime_edit_payload(value)?;
        return Ok(());
    }
    local_proposal(value)?;
    finite(&value["value"], "value")?;
    nonempty(&value["keyframeId"], "keyframeId")?;
    if let Some(interpolation) = raw.get("interpolation") {
        choice(
            interpolation,
            "interpolation",
            &["linear", "hold", "bezier"],
        )?;
    }
    if let Some(patches) = raw.get("curvePatches") {
        for record in patches.as_array().ok_or("curvePatches must be an array")? {
            fields(
                object(record, "curve patch record")?,
                &["componentKey", "patch"],
            )?;
            if record["componentKey"].as_str() != Some("value") {
                return Err("retime curve patch componentKey must be value".into());
            }
            validate_curve_patch(&record["patch"])?;
        }
    }
    Ok(())
}

/// Plan input-ordered point edits using only the original mapping. Returns the
/// desired raw retime object without deriving duration or clipping dependencies.
/// Mixed edits apply this object to their final ordinary-edited draft once.
pub(crate) fn plan_raw_retime_point_upserts(
    original: &Value,
    upserts: &[Value],
) -> Result<Value, String> {
    if upserts.is_empty() {
        return Err("upsert points must be a non-empty array".into());
    }
    for upsert in upserts {
        validate_point_upsert(upsert)?;
    }
    let raw = object(original, "retime element")?;
    if !matches!(original["type"].as_str(), Some("video" | "audio")) {
        return Err("retime updates require a video or audio element".into());
    }
    for upsert in upserts {
        if upsert
            .get("elementId")
            .is_some_and(|id| id != &original["id"])
        {
            return Err("retime elementId does not match target element".into());
        }
    }
    if let Some(points) = raw
        .get("retime")
        .and_then(|retime| retime.get("points"))
        .and_then(Value::as_array)
    {
        let mut ids = HashSet::with_capacity(points.len());
        for point in points {
            let id = nonempty(&point["id"], "retime point id")?;
            if !ids.insert(id) {
                return Err(format!("duplicate retime point id {id}"));
            }
        }
    }
    let normalized = normalize_raw_retime(raw.get("retime")).map_err(|error| error.to_string())?;
    let compiled = compile_raw_retime(normalized.as_ref()).map_err(|error| error.to_string())?;
    let duration = unsigned_tick(&original["duration"], "duration")?;
    let trim_start = unsigned_tick(&original["trimStart"], "trimStart")?;
    let trim_end = unsigned_tick(&original["trimEnd"], "trimEnd")?;
    let source_end = match raw.get("sourceDuration") {
        Some(source) => finite(source, "sourceDuration")? - trim_end,
        None => trim_start + compiled.clip_to_source(duration, trim_start, 1.0),
    };
    let mapping = OriginalMapping {
        compiled,
        duration,
        trim_start,
        source_end,
    };
    let mut config = normalized
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let original_points = if config.get("mode").and_then(Value::as_str) == Some("curve") {
        config["points"]
            .as_array()
            .cloned()
            .ok_or("retime curve points must be an array")?
    } else {
        Vec::new()
    };
    // Compute every source anchor before any edit can alter the mapping.
    let planned: Vec<(String, i64)> = upserts
        .iter()
        .map(|upsert| {
            let id = nonempty(&upsert["keyframeId"], "keyframeId")?.to_owned();
            let source = mapping.anchor(upsert, &original_points, &id)?;
            Ok((id, source))
        })
        .collect::<Result<_, String>>()?;
    let mut points = original_points;
    for (upsert, (id, source)) in upserts.iter().zip(planned) {
        let previous = points
            .iter()
            .find(|point| point["id"].as_str() == Some(id.as_str()))
            .or_else(|| {
                points
                    .iter()
                    .find(|point| point["sourceTime"].as_f64() == Some(source as f64))
            });
        let mut point = previous
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        point.insert("id".into(), json!(id));
        point.insert("sourceTime".into(), json!(source));
        point.insert(
            "rate".into(),
            json!(normalized_rate(finite(&upsert["value"], "value")?)),
        );
        if let Some(interpolation) = upsert.get("interpolation").and_then(Value::as_str) {
            point.insert(
                "segmentToNext".into(),
                json!(if interpolation == "hold" {
                    "step"
                } else {
                    interpolation
                }),
            );
        } else {
            point
                .entry("segmentToNext")
                .or_insert_with(|| json!("linear"));
        }
        point.entry("tangentMode").or_insert_with(|| json!("auto"));
        if let Some(patches) = upsert.get("curvePatches").and_then(Value::as_array) {
            for record in patches {
                apply_curve_patch(&mut point, object(&record["patch"], "patch")?, None)?;
            }
        }
        points.retain(|point| {
            point["id"].as_str() != Some(id.as_str())
                && point["sourceTime"].as_f64() != Some(source as f64)
        });
        points.push(Value::Object(point));
    }
    config.insert("mode".into(), json!("curve"));
    config.insert("points".into(), Value::Array(points));
    Ok(Value::Object(config))
}

/// Return a complete independent target draft, never publishing partial edits.
pub(crate) fn apply_raw_retime_edit(
    original: &Value,
    payload: &Value,
    operation_id: &str,
) -> Result<Value, String> {
    validate_retime_edit_payload(payload)?;
    let raw = object(original, "retime element")?;
    if !matches!(original["type"].as_str(), Some("video" | "audio")) {
        return Err("retime updates require a video or audio element".into());
    }
    if original["id"] != payload["elementId"] {
        return Err("retime elementId does not match target element".into());
    }
    // Check every persisted ID before source-time normalization can hide one.
    if let Some(points) = raw
        .get("retime")
        .and_then(|retime| retime.get("points"))
        .and_then(Value::as_array)
    {
        let mut ids = HashSet::with_capacity(points.len());
        for point in points {
            let id = nonempty(&point["id"], "retime point id")?;
            if !ids.insert(id) {
                return Err(format!("duplicate retime point id {id}"));
            }
        }
    }
    let normalized = normalize_raw_retime(raw.get("retime")).map_err(|error| error.to_string())?;
    let compiled = compile_raw_retime(normalized.as_ref()).map_err(|error| error.to_string())?;
    let duration = unsigned_tick(&original["duration"], "duration")?;
    let trim_start = unsigned_tick(&original["trimStart"], "trimStart")?;
    let trim_end = unsigned_tick(&original["trimEnd"], "trimEnd")?;
    let source_end = match raw.get("sourceDuration") {
        Some(source) => finite(source, "sourceDuration")? - trim_end,
        // Keep fractional fallback source duration until final duration rounding.
        None => trim_start + compiled.clip_to_source(duration, trim_start, 1.0),
    };
    let mapping = OriginalMapping {
        compiled,
        duration,
        trim_start,
        source_end,
    };
    let mut config = normalized
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let points = if config.get("mode").and_then(Value::as_str) == Some("curve") {
        config["points"]
            .as_array()
            .cloned()
            .ok_or("retime curve points must be an array")?
    } else {
        Vec::new()
    };
    let action = payload["action"].as_str().ok_or("action required")?;
    match action {
        "set-constant" => {
            constant(&mut config, finite(&payload["rate"], "rate")?);
            if let Some(pitch) = payload.get("maintainPitch") {
                config.insert("maintainPitch".into(), pitch.clone());
            }
        }
        "set-pitch" => {
            if normalized.is_none() {
                config.insert("rate".into(), json!(1.0));
            }
            config.insert("maintainPitch".into(), payload["maintainPitch"].clone());
        }
        "clear" => {}
        "upsert-point" => {
            let id = nonempty(&payload["keyframeId"], "keyframeId")?;
            let source = mapping.anchor(payload, &points, id)?;
            let previous = points
                .iter()
                .find(|point| point["id"].as_str() == Some(id))
                .or_else(|| {
                    points
                        .iter()
                        .find(|point| point["sourceTime"].as_f64() == Some(source as f64))
                });
            let mut point = previous
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            point.insert("id".into(), json!(id));
            point.insert("sourceTime".into(), json!(source));
            point.insert(
                "rate".into(),
                json!(normalized_rate(finite(&payload["value"], "value")?)),
            );
            if let Some(interpolation) = payload.get("interpolation").and_then(Value::as_str) {
                point.insert(
                    "segmentToNext".into(),
                    json!(if interpolation == "hold" {
                        "step"
                    } else {
                        interpolation
                    }),
                );
            } else {
                point
                    .entry("segmentToNext")
                    .or_insert_with(|| json!("linear"));
            }
            point.entry("tangentMode").or_insert_with(|| json!("auto"));
            let mut next: Vec<_> = points
                .into_iter()
                .filter(|point| {
                    point["id"].as_str() != Some(id)
                        && point["sourceTime"].as_f64() != Some(source as f64)
                })
                .collect();
            next.push(Value::Object(point));
            config.insert("mode".into(), json!("curve"));
            config.insert("points".into(), Value::Array(next));
        }
        "remove-points" => {
            let ids = payload["keyframeIds"]
                .as_array()
                .ok_or("keyframeIds required")?;
            let sample = finite(&payload["sampleTime"], "sampleTime")?.clamp(0.0, duration);
            let rate = mapping
                .compiled
                .effective_rate_at_clip(sample, trim_start, 1.0);
            let next: Vec<_> = points
                .iter()
                .filter(|point| !ids.contains(&point["id"]))
                .cloned()
                .collect();
            if next.len() == points.len() {
                return Err(missing(nonempty(&ids[0], "keyframeId")?));
            }
            if next.is_empty() {
                constant(&mut config, rate);
            } else {
                config.insert("points".into(), Value::Array(next));
            }
        }
        "move-points" => {
            let moves = payload["moves"].as_array().ok_or("moves required")?;
            let mut moved = Vec::with_capacity(moves.len());
            let mut moved_ids = HashSet::with_capacity(moves.len());
            // Every point and anchor is resolved against the unchanged original.
            for movement in moves {
                let id = nonempty(&movement["keyframeId"], "keyframeId")?;
                let previous = points
                    .iter()
                    .find(|point| point["id"].as_str() == Some(id))
                    .ok_or_else(|| missing(id))?;
                let source = mapping.anchor(movement, &points, id)?;
                let mut point = previous.clone();
                point["sourceTime"] = json!(source);
                moved.push(point);
                moved_ids.insert(id);
            }
            let mut next: Vec<_> = points
                .into_iter()
                .filter(|point| {
                    !point["id"]
                        .as_str()
                        .is_some_and(|id| moved_ids.contains(id))
                })
                .collect();
            // The shared stable source-time normalization makes the last move win.
            next.extend(moved);
            config.insert("points".into(), Value::Array(next));
        }
        "curve" => {
            let id = nonempty(&payload["keyframeId"], "keyframeId")?;
            let index = points
                .iter()
                .position(|point| point["id"].as_str() == Some(id))
                .ok_or_else(|| missing(id))?;
            let previous = &points[index];
            let clip_mapping = if payload["handleTimeDomain"].as_str() == Some("clip") {
                Some(&mapping)
            } else {
                None
            };
            let mut point = object(previous, "retime point")?.clone();
            let patch = object(&payload["patch"], "patch")?;
            apply_curve_patch(&mut point, patch, clip_mapping)?;
            let mut next = points;
            next[index] = Value::Object(point);
            config.insert("points".into(), Value::Array(next));
        }
        _ => unreachable!(),
    }
    let desired = if action == "clear" {
        None
    } else {
        Some(Value::Object(config))
    };
    // One dependency enforcement boundary; no scene/model narrowing or draft commit.
    apply_raw_retime_update(original, desired.as_ref(), operation_id)
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn element(retime: Value) -> Value {
        json!({"id":"element","type":"video","startTime":0,"duration":100,"trimStart":20,"trimEnd":0,"sourceDuration":220,"retime":retime,"opaque":{"keep":true}})
    }

    fn payload(action: Value) -> Value {
        let mut payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"element"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(action.as_object().unwrap().clone());
        payload
    }

    fn apply(original: &Value, action: Value) -> Value {
        apply_raw_retime_edit(original, &payload(action), "operation").unwrap()
    }

    #[test]
    fn rounded_diamond_keeps_absolute_anchor_and_inherited_fields() {
        let original = element(
            json!({"mode":"curve","maintainPitch":false,"extra":8,"points":[{"id":"speed","sourceTime":43,"rate":5,"foreign":{"a":1},"rightHandle":{"dt":10,"dv":0,"extra":9}}]}),
        );
        let next = apply(
            &original,
            json!({"action":"upsert-point","time":5,"value":3,"keyframeId":"speed"}),
        );
        let point = &next["retime"]["points"][0];
        assert_eq!(point["sourceTime"], json!(43));
        assert!(point["sourceTime"].as_i64().is_some());
        assert_eq!(point["foreign"], original["retime"]["points"][0]["foreign"]);
        assert_eq!(
            point["rightHandle"],
            original["retime"]["points"][0]["rightHandle"]
        );
        assert_eq!(point["segmentToNext"], json!("linear"));
        assert_eq!(point["tangentMode"], json!("auto"));
        assert_eq!(next["retime"]["maintainPitch"], json!(false));
    }

    #[test]
    fn first_point_uses_curve_defaults_clamps_and_preserves_config() {
        let original = element(json!({"rate":2,"maintainPitch":false,"extra":8}));
        let next = apply(
            &original,
            json!({"action":"upsert-point","time":-10,"value":0,"keyframeId":"new"}),
        );
        assert_eq!(next["retime"]["mode"], json!("curve"));
        assert_eq!(next["retime"]["extra"], json!(8));
        assert_eq!(
            next["retime"]["points"][0],
            json!({"id":"new","sourceTime":20,"rate":1.0,"segmentToNext":"linear","tangentMode":"auto"})
        );
    }

    #[test]
    fn edited_id_wins_collision_and_hidden_points_survive() {
        let original = element(
            json!({"mode":"curve","points":[{"id":"hidden","sourceTime":-50,"rate":2},{"id":"a","sourceTime":40,"rate":2,"foreign":4},{"id":"b","sourceTime":80,"rate":2}]}),
        );
        let next = apply(
            &original,
            json!({"action":"upsert-point","time":10,"sourceTime":80,"value":3,"keyframeId":"a","interpolation":"hold"}),
        );
        assert_eq!(next["retime"]["points"].as_array().unwrap().len(), 2);
        assert_eq!(next["retime"]["points"][0]["id"], json!("hidden"));
        assert_eq!(next["retime"]["points"][1]["id"], json!("a"));
        assert_eq!(next["retime"]["points"][1]["foreign"], json!(4));
        assert_eq!(next["retime"]["points"][1]["segmentToNext"], json!("step"));
    }

    #[test]
    fn final_deletion_samples_original_playhead_and_preserves_false_pitch() {
        let original = element(
            json!({"mode":"curve","maintainPitch":false,"extra":{"keep":1},"points":[{"id":"a","sourceTime":20,"rate":1},{"id":"b","sourceTime":220,"rate":3}]}),
        );
        let next = apply(
            &original,
            json!({"action":"remove-points","keyframeIds":["a","b"],"sampleTime":0}),
        );
        assert_eq!(
            next["retime"],
            json!({"rate":1.0,"maintainPitch":false,"extra":{"keep":1}})
        );
        assert_eq!(next["duration"], json!(200));
    }

    #[test]
    fn multi_move_uses_original_mapping_preserves_points_and_last_input_wins() {
        let original = element(
            json!({"mode":"curve","points":[{"id":"a","sourceTime":20,"rate":1,"segmentToNext":"step","foreign":1},{"id":"b","sourceTime":120,"rate":2,"leftHandle":{"dt":-4,"dv":0.2,"foreign":3}},{"id":"hidden","sourceTime":400,"rate":2}]}),
        );
        let next = apply(
            &original,
            json!({"action":"move-points","moves":[{"keyframeId":"b","time":50},{"keyframeId":"a","time":75}]}),
        );
        assert_eq!(next["retime"]["points"][0]["sourceTime"], json!(70));
        assert_eq!(next["retime"]["points"][1]["sourceTime"], json!(95));
        assert_eq!(next["retime"]["points"][0]["id"], json!("b"));
        assert_eq!(next["retime"]["points"][1]["id"], json!("a"));
        assert_eq!(
            next["retime"]["points"][0]["leftHandle"],
            original["retime"]["points"][1]["leftHandle"]
        );
        let collided = apply(
            &original,
            json!({"action":"move-points","moves":[{"keyframeId":"b","time":50},{"keyframeId":"a","time":50}]}),
        );
        assert_eq!(collided["retime"]["points"][0]["id"], json!("a"));
        assert_eq!(collided["retime"]["points"][1]["id"], json!("hidden"));
    }

    #[test]
    fn curve_handles_convert_clip_ticks_bound_rate_and_keep_foreign_fields() {
        let original = element(
            json!({"mode":"curve","points":[{"id":"a","sourceTime":60,"rate":2,"leftHandle":{"dt":-3,"dv":0,"extra":7},"rightHandle":{"dt":3,"dv":0}}]}),
        );
        let next = apply(
            &original,
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"clip","patch":{"leftHandle":{"dt":-5,"dv":-10},"rightHandle":null}}),
        );
        let point = &next["retime"]["points"][0];
        assert_eq!(point["leftHandle"], json!({"dt":-10,"dv":-1.99,"extra":7}));
        assert!(point["leftHandle"]["dt"].as_i64().is_some());
        assert!(point.get("rightHandle").is_none());
        assert!(point.get("segmentToNext").is_none());
        assert!(point.get("tangentMode").is_none());
        let source = apply(
            &original,
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"source","patch":{"rightHandle":{"dt":5,"dv":20},"tangentMode":"broken"}}),
        );
        assert_eq!(
            source["retime"]["points"][0]["rightHandle"],
            json!({"dt":5,"dv":3.0})
        );
    }

    #[test]
    fn signed_handle_rounding_matches_javascript_ties() {
        let original =
            element(json!({"mode":"curve","points":[{"id":"a","sourceTime":20,"rate":0.5}]}));
        let next = apply(
            &original,
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"clip","patch":{"leftHandle":{"dt":-1,"dv":0}}}),
        );
        assert_eq!(next["retime"]["points"][0]["leftHandle"]["dt"], json!(0));
    }

    #[test]
    fn constant_pitch_and_clear_preserve_raw_dependencies_and_fractional_fallback() {
        let mut original = element(
            json!({"mode":"curve","maintainPitch":false,"extra":4,"points":[{"id":"a","sourceTime":20,"rate":2}]}),
        );
        let next = apply(&original, json!({"action":"set-constant","rate":4}));
        assert_eq!(
            next["retime"],
            json!({"maintainPitch":false,"extra":4,"rate":4.0})
        );
        assert_eq!(next["duration"], json!(50));
        assert_eq!(next["opaque"], original["opaque"]);
        let pitch = apply(
            &original,
            json!({"action":"set-pitch","maintainPitch":true}),
        );
        assert_eq!(
            pitch["retime"]["points"],
            json!([{"id":"a","sourceTime":20,"rate":2.0}])
        );
        assert_eq!(pitch["duration"], json!(100));
        let cleared = apply(&original, json!({"action":"clear"}));
        assert!(cleared.get("retime").is_none());
        assert_eq!(cleared["duration"], json!(200));
        original.as_object_mut().unwrap().remove("sourceDuration");
        original["duration"] = json!(1);
        original["retime"] = json!({"rate":1.4});
        let fallback = apply(&original, json!({"action":"set-constant","rate":0.6}));
        assert_eq!(fallback["duration"], json!(2));
        assert!(fallback.get("sourceDuration").is_none());
        original.as_object_mut().unwrap().remove("retime");
        let pitch = apply(
            &original,
            json!({"action":"set-pitch","maintainPitch":false}),
        );
        assert_eq!(pitch["retime"], json!({"rate":1.0,"maintainPitch":false}));
    }

    #[test]
    fn rate_policy_rejects_invalid_and_normalizes_nonpositive_exactly() {
        let original = element(json!({"rate":2}));
        for (rate, expected) in [(0.0, 1.0), (-3.0, 1.0), (0.001, 0.01), (8.0, 5.0)] {
            let next = apply(&original, json!({"action":"set-constant","rate":rate}));
            assert_eq!(next["retime"]["rate"], json!(expected));
        }
        assert!(validate_retime_edit_payload(&payload(
            json!({"action":"set-constant","rate":null})
        ))
        .is_err());
    }

    #[test]
    fn malformed_missing_unsupported_and_unsafe_edits_are_atomic() {
        let original =
            element(json!({"mode":"curve","points":[{"id":"a","sourceTime":20,"rate":2}]}));
        let before = original.clone();
        for action in [
            json!({"action":"unknown"}),
            json!({"action":"clear","rate":2}),
            json!({"action":"move-points","moves":[{"keyframeId":"a","time":0},{"keyframeId":"a","time":2}]}),
            json!({"action":"move-points","moves":[{"keyframeId":"a","time":0},{"keyframeId":"missing","time":2}]}),
            json!({"action":"remove-points","keyframeIds":["missing"],"sampleTime":0}),
            json!({"action":"upsert-point","keyframeId":"a","time":9007199254740992_u64,"value":2}),
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"source","patch":{}}),
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"source","patch":{"rightHandle":{"dt":-1,"dv":0}}}),
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"clip","patch":{"rightHandle":{"dt":9007199254740991_i64,"dv":0}}}),
        ] {
            assert!(apply_raw_retime_edit(&original, &payload(action), "operation").is_err());
            assert_eq!(original, before);
        }
        let error = apply_raw_retime_edit(&original, &payload(json!({"action":"curve","keyframeId":"missing","handleTimeDomain":"source","patch":{"tangentMode":"auto"}})), "operation").unwrap_err();
        assert_eq!(error, "retime point not found: missing");
        let mut unsupported = original.clone();
        unsupported["type"] = json!("image");
        assert!(apply_raw_retime_edit(
            &unsupported,
            &payload(json!({"action":"clear"})),
            "operation"
        )
        .is_err());
        let mut duplicate = original.clone();
        duplicate["retime"]["points"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"a","sourceTime":20,"rate":3}));
        assert!(apply_raw_retime_edit(
            &duplicate,
            &payload(json!({"action":"clear"})),
            "operation"
        )
        .unwrap_err()
        .contains("duplicate retime point id"));
        let mut malformed = original.clone();
        malformed["retime"].as_object_mut().unwrap().remove("mode");
        assert!(apply_raw_retime_edit(
            &malformed,
            &payload(json!({"action":"clear"})),
            "operation"
        )
        .is_err());
        let mut wrong_id = payload(json!({"action":"clear"}));
        wrong_id["elementId"] = json!("other");
        assert!(apply_raw_retime_edit(&original, &wrong_id, "operation").is_err());
    }

    #[test]
    fn clip_handle_conversion_uses_original_unrounded_point_coordinate() {
        // r(s)=1+(s-20)/100; around s=120, a ten-clip-tick handle
        // reaches source offset 200*(exp(0.1)-1), independently ~21.034 ticks.
        let original = element(
            json!({"mode":"curve","points":[{"id":"start","sourceTime":20,"rate":1},{"id":"middle","sourceTime":120,"rate":2},{"id":"end","sourceTime":220,"rate":3}]}),
        );
        let next = apply(
            &original,
            json!({"action":"curve","keyframeId":"middle","handleTimeDomain":"clip","patch":{"leftHandle":{"dt":-10,"dv":0},"rightHandle":{"dt":10,"dv":0}}}),
        );
        assert_eq!(next["retime"]["points"][1]["leftHandle"]["dt"], json!(-19));
        assert_eq!(next["retime"]["points"][1]["rightHandle"]["dt"], json!(21));
    }

    #[test]
    fn duration_dependencies_are_enforced_with_stable_boundary_identity() {
        let mut original = element(json!({"rate":2}));
        original["animations"] = json!({"future.scalar":{"extra":3,"keys":[{"id":"start","time":0,"value":0,"segmentToNext":"linear"},{"id":"end","time":100,"value":10}]}});
        original["movements"] = json!([{"id":"movement","presetId":"host","label":"Movement","startTime":0,"duration":100,"curveStart":0.25,"curveEnd":0.75,"channels":{"host":[{"time":0,"value":2},{"time":1,"value":10}]},"params":{},"opaque":4}]);
        let action = json!({"action":"set-constant","rate":4});
        let next = apply(&original, action.clone());
        assert_eq!(next, apply(&original, action));
        let keys = next["animations"]["future.scalar"]["keys"]
            .as_array()
            .unwrap();
        assert_eq!(keys.last().unwrap()["time"], json!(50));
        assert_eq!(keys.last().unwrap()["value"], json!(5.0));
        assert_eq!(next["animations"]["future.scalar"]["extra"], json!(3));
        assert_eq!(next["movements"][0]["duration"], json!(50));
        assert_eq!(next["movements"][0]["curveEnd"], json!(0.5));
        assert_eq!(next["movements"][0]["opaque"], json!(4));
        for field in [
            "startTime",
            "trimStart",
            "trimEnd",
            "sourceDuration",
            "opaque",
        ] {
            assert_eq!(next[field], original[field]);
        }
    }

    #[test]
    fn payload_schema_rejects_unknown_nested_fields_and_wrong_types() {
        for action in [
            json!({"action":"set-pitch","maintainPitch":0}),
            json!({"action":"set-constant","rate":2,"maintainPitch":null}),
            json!({"action":"remove-points","keyframeIds":[],"sampleTime":0}),
            json!({"action":"upsert-point","keyframeId":"a","time":0,"value":2,"interpolation":"step"}),
            json!({"action":"move-points","moves":[{"keyframeId":"a","time":0,"unexpected":1}]}),
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"source","patch":{"extra":1}}),
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"source","patch":{"leftHandle":{"dt":-1,"dv":0,"extra":1}}}),
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"source","patch":{"tangentMode":"unknown"}}),
            json!({"action":"curve","keyframeId":"a","handleTimeDomain":"other","patch":{"segmentToNext":"linear"}}),
        ] {
            assert!(validate_retime_edit_payload(&payload(action)).is_err());
        }
        for (field, value) in [
            ("payloadVersion", json!(2)),
            ("elementId", json!("")),
            ("sourceTrackId", json!(null)),
        ] {
            let mut value_payload = payload(json!({"action":"clear"}));
            value_payload[field] = value;
            assert!(validate_retime_edit_payload(&value_payload).is_err());
        }
    }

    #[test]
    fn batched_upserts_never_clip_dependencies_to_intermediate_duration() {
        let mut original = element(json!({"rate":1,"maintainPitch":false,"extra":8}));
        original["duration"] = json!(200);
        original["animations"] = json!({"ordinary":{"keys":[{"id":"a","time":0,"value":0,"segmentToNext":"linear","tangentMode":"flat"},{"id":"keep","time":150,"value":10,"segmentToNext":"linear","tangentMode":"flat"}]}});
        original["movements"] = json!([{"id":"keep-movement","presetId":"host","label":"Movement","startTime":100,"duration":80,"curveStart":0.25,"curveEnd":0.75,"channels":{"host":[{"time":0,"value":0},{"time":1,"value":1}]},"params":{},"opaque":7}]);
        let desired = plan_raw_retime_point_upserts(
            &original,
            &[
                json!({"keyframeId":"speed","time":0,"value":5,"interpolation":"hold"}),
                payload(json!({"action":"upsert-point","keyframeId":"speed","time":0,"value":1})),
            ],
        )
        .unwrap();
        let next = apply_raw_retime_update(&original, Some(&desired), "batch").unwrap();
        assert_eq!(next["duration"], json!(200));
        assert_eq!(next["animations"], original["animations"]);
        assert_eq!(next["movements"], original["movements"]);
        assert_eq!(next["retime"]["points"].as_array().unwrap().len(), 1);
        assert_eq!(next["retime"]["points"][0]["segmentToNext"], json!("step"));
        assert_eq!(next["retime"]["maintainPitch"], json!(false));
        assert_eq!(next["retime"]["extra"], json!(8));
    }

    #[test]
    fn batched_upserts_freeze_anchors_and_last_edit_wins_source_collision() {
        let mut original = element(json!({"rate":1}));
        original["duration"] = json!(200);
        let desired = plan_raw_retime_point_upserts(
            &original,
            &[
                json!({"keyframeId":"first","time":0,"value":5}),
                json!({"keyframeId":"second","time":100,"value":2,"interpolation":"bezier"}),
                json!({"keyframeId":"winner","time":100,"value":3}),
            ],
        )
        .unwrap();
        let next = apply_raw_retime_update(&original, Some(&desired), "batch").unwrap();
        let points = next["retime"]["points"].as_array().unwrap();
        assert_eq!(points.len(), 2);
        assert_eq!(points[0]["sourceTime"], json!(20));
        assert_eq!(points[1]["sourceTime"], json!(120));
        assert_eq!(points[1]["id"], json!("winner"));
        assert_eq!(points[1]["segmentToNext"], json!("bezier"));
        let before = original.clone();
        assert!(plan_raw_retime_point_upserts(
            &original,
            &[
                json!({"keyframeId":"first","time":0,"value":5}),
                json!({"keyframeId":"bad","time":0,"value":null}),
            ],
        )
        .is_err());
        assert_eq!(original, before);
    }

    #[test]
    fn pure_point_plan_combines_with_ordinary_draft_before_one_enforcement() {
        let mut original = element(json!({"rate":1}));
        original["duration"] = json!(200);
        let desired = plan_raw_retime_point_upserts(
            &original,
            &[
                json!({"keyframeId":"speed","time":0,"value":5}),
                json!({"keyframeId":"speed","time":0,"value":1}),
            ],
        )
        .unwrap();
        assert_eq!(desired["mode"], json!("curve"));
        assert!(desired.get("duration").is_none());
        assert!(desired.get("animations").is_none());
        let mut draft = original.clone();
        draft["animations"] = json!({"pasted":{"keys":[{"id":"ordinary","time":150,"value":9}]}});
        draft["ordinaryMetadata"] = json!({"keep":true});
        let next = apply_raw_retime_update(&draft, Some(&desired), "mixed-paste").unwrap();
        assert_eq!(next["duration"], json!(200));
        assert_eq!(
            next["animations"],
            json!({"pasted":{"keys":[{"id":"ordinary","time":150,"value":9},{"id":"mixed-paste:animation:6:pasted:left","time":200,"value":9}]}})
        );
        assert_eq!(next["ordinaryMetadata"], draft["ordinaryMetadata"]);
        assert!(original.get("animations").is_none());
    }

    #[test]
    fn ripple_is_optional_validated_and_left_to_the_outer_executor() {
        let original = element(json!({"rate":2}));
        for ripple in ["close", "leave"] {
            let mut action = payload(json!({"action":"set-constant","rate":4}));
            action["ripple"] = json!(ripple);
            assert!(validate_retime_edit_payload(&action).is_ok());
            let next = apply_raw_retime_edit(&original, &action, "operation").unwrap();
            assert_eq!(next["startTime"], original["startTime"]);
            assert_eq!(next["duration"], json!(50));
        }
        for ripple in [json!(null), json!(true), json!("unknown")] {
            let mut action = payload(json!({"action":"clear"}));
            action["ripple"] = ripple;
            assert!(validate_retime_edit_payload(&action).is_err());
        }
    }

    #[test]
    fn pasted_source_curve_patches_apply_to_collision_winner_before_enforcement() {
        let original = element(
            json!({"mode":"curve","points":[{"id":"old","sourceTime":60,"rate":2,"foreign":4,"leftHandle":{"dt":-3,"dv":0,"extra":7},"rightHandle":{"dt":3,"dv":0}}]}),
        );
        let desired = plan_raw_retime_point_upserts(&original, &[
            json!({"keyframeId":"winner","time":0,"sourceTime":60,"value":3,"curvePatches":[{"componentKey":"value","patch":{"leftHandle":{"dt":-8,"dv":-20},"rightHandle":null,"segmentToNext":"bezier","tangentMode":"broken"}}]}),
        ]).unwrap();
        let point = &desired["points"][0];
        assert_eq!(point["id"], json!("winner"));
        assert_eq!(point["foreign"], json!(4));
        assert_eq!(point["leftHandle"], json!({"dt":-8,"dv":-2.99,"extra":7}));
        assert!(point.get("rightHandle").is_none());
        assert_eq!(point["segmentToNext"], json!("bezier"));
        assert_eq!(point["tangentMode"], json!("broken"));
        let public = payload(
            json!({"action":"upsert-point","keyframeId":"winner","time":0,"value":3,"curvePatches":[]}),
        );
        assert!(validate_retime_edit_payload(&public).is_err());
    }

    #[test]
    fn paste_curve_patch_schema_is_strict_and_rejects_atomically() {
        let original = element(json!({"rate":1}));
        let before = original.clone();
        for patches in [
            json!([{"componentKey":"x","patch":{"tangentMode":"auto"}}]),
            json!([{"componentKey":"value","patch":{}}]),
            json!([{"componentKey":"value","patch":{"leftHandle":{"dt":1,"dv":0}}}]),
            json!([{"componentKey":"value","patch":{"rightHandle":{"dt":1.5,"dv":0}}}]),
            json!([{"componentKey":"value","patch":{"tangentMode":"unknown"}}]),
            json!([{"componentKey":"value","patch":{"rightHandle":null},"unknown":1}]),
            json!(null),
        ] {
            let upsert = json!({"keyframeId":"a","time":0,"value":2,"curvePatches":patches});
            assert!(plan_raw_retime_point_upserts(&original, &[upsert]).is_err());
            assert_eq!(original, before);
        }
    }
}
