//! Lossless canonical execution for grouped timeline edge resizing.
//!
//! This module deliberately operates on raw scene JSON.  Only owned timing
//! fields and duration-dependent data are changed; all other persisted data
//! remains in the original JSON representation.

use crate::{compute_group_resize, GroupResizeMember, GroupResizeRequest, ResizeSide};
use serde_json::{Map, Value};
use std::collections::HashSet;
use time::FrameRate;

const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;

#[derive(Clone, Copy)]
struct TrackLocation {
    group: &'static str,
    index: usize,
}

struct Target<'a> {
    location: TrackLocation,
    index: usize,
    element: &'a Value,
}

struct ResizePlan<'a> {
    members: Vec<GroupResizeMember>,
    targets: Vec<Target<'a>>,
}

/// Apply one raw `timeline.resize` command and return its scene identity and
/// inner (unwrapped) scene payload.  Callers retain ownership of committing
/// the returned draft to the document envelope.
pub fn execute_resize(document: &Value, command: &Value) -> Result<(String, Value), String> {
    let scene_id = required_text(command.get("sceneId"), "sceneId")?.to_owned();
    let command_id = required_text(command.get("commandId"), "commandId")?;
    let payload = command.get("payload").ok_or("resize payload missing")?;
    let (references, side, delta_time, close_ripple) = parse_payload(payload)?;
    let fps = document_frame_rate(document)?;
    let original = scene_payload(document, &scene_id)?;
    let plan = resolve_resize_plan(
        original
            .get("tracks")
            .ok_or("resize scene tracks missing")?,
        &references,
    )?;
    let resized = compute_group_resize(&GroupResizeRequest {
        members: plan.members,
        side,
        delta_time,
        fps,
    })?;
    let mut scene = original.clone();
    for (ordinal, (target, update)) in plan.targets.iter().zip(&resized.updates).enumerate() {
        let operation_id = format!("{command_id}:resize:{ordinal}");
        let replacement = apply_patch(
            target.element,
            update.patch.start_time,
            update.patch.duration,
            update.patch.trim_start,
            update.patch.trim_end,
            &operation_id,
        )?;
        let elements = raw_track_elements_mut(&mut scene, target.location)
            .ok_or("resize source track disappeared from private draft")?;
        let output = elements
            .get_mut(target.index)
            .ok_or("resize target disappeared from private draft")?;
        *output = replacement;
    }
    if close_ripple {
        let selected_ids = references
            .iter()
            .map(|(_, element_id)| element_id.clone())
            .collect();
        crate::edit_exec::apply_batch_ripple_with_duplicates(
            &original,
            &mut scene,
            Some(&selected_ids),
            true,
        )
        .map_err(str::to_owned)?;
    }
    Ok((scene_id, scene))
}

/// Validate only the canonical resize payload, without requiring document state.
pub fn validate_resize_payload(payload: &Value) -> Result<(), String> {
    parse_payload(payload).map(|_| ())
}

/// Resolve canonical source-qualified references into the raw geometry that
/// feeds group resize math. Selected references are excluded from neighbors.
pub fn build_resize_members(
    tracks: &Value,
    selected_elements: &[(String, String)],
) -> Result<Vec<GroupResizeMember>, String> {
    resolve_resize_plan(tracks, selected_elements).map(|plan| plan.members)
}

/// JSON convenience API for the WASM UI boundary.
pub fn build_resize_members_json(input: &str) -> Result<String, String> {
    let input: Value = serde_json::from_str(input)
        .map_err(|error| format!("invalid resize member request: {error}"))?;
    let object = input
        .as_object()
        .ok_or("resize member request must be an object")?;
    if object.len() != 2
        || !object.contains_key("tracks")
        || !object.contains_key("selectedElements")
    {
        return Err("resize member request contains unknown fields".into());
    }
    let selected = input["selectedElements"]
        .as_array()
        .filter(|references| (1..=10_000).contains(&references.len()))
        .ok_or("selectedElements must contain 1 through 10000 references")?;
    let mut unique = HashSet::with_capacity(selected.len());
    let mut references = Vec::with_capacity(selected.len());
    for reference in selected {
        let object = reference
            .as_object()
            .ok_or("selected element reference must be an object")?;
        if object.len() != 2 || !object.contains_key("trackId") || !object.contains_key("elementId")
        {
            return Err("selected element reference contains unknown fields".into());
        }
        let track_id = required_text(reference.get("trackId"), "selected trackId")?.to_owned();
        let element_id =
            required_text(reference.get("elementId"), "selected elementId")?.to_owned();
        if !unique.insert((track_id.clone(), element_id.clone())) {
            return Err(format!(
                "duplicate selected element: {track_id}/{element_id}"
            ));
        }
        references.push((track_id, element_id));
    }
    let members = build_resize_members(&input["tracks"], &references)?;
    serde_json::to_string(&members).map_err(|error| format!("serialize resize members: {error}"))
}

fn resolve_resize_plan<'a>(
    tracks: &'a Value,
    references: &[(String, String)],
) -> Result<ResizePlan<'a>, String> {
    let tracks = raw_scene_tracks(tracks)?;
    let selected: HashSet<(&str, &str)> = references
        .iter()
        .map(|(track_id, element_id)| (track_id.as_str(), element_id.as_str()))
        .collect();
    let mut targets = Vec::with_capacity(references.len());
    let mut members = Vec::with_capacity(references.len());
    for (track_id, element_id) in references {
        let mut matches = tracks
            .iter()
            .filter(|(_, track)| track["id"].as_str() == Some(track_id.as_str()));
        let Some((location, track)) = matches.next() else {
            return Err(format!("resize source track not found: {track_id}"));
        };
        if matches.next().is_some() {
            return Err(format!("resize source track is ambiguous: {track_id}"));
        }
        let elements = track["elements"]
            .as_array()
            .ok_or("resize source track elements must be an array")?;
        let mut matching_indices = elements.iter().enumerate().filter_map(|(index, element)| {
            (element["id"].as_str() == Some(element_id.as_str())).then_some(index)
        });
        let Some(index) = matching_indices.next() else {
            return Err(format!("resize target not found: {track_id}/{element_id}"));
        };
        if matching_indices.next().is_some() {
            return Err(format!(
                "resize target is ambiguous: {track_id}/{element_id}"
            ));
        }
        let element = &elements[index];
        let start_time = nonnegative_tick(element.get("startTime"), "element startTime")?;
        let duration = nonnegative_tick(element.get("duration"), "element duration")?;
        let end = checked_end(start_time, duration, "element interval")?;
        let trim_start = nonnegative_tick(element.get("trimStart"), "element trimStart")?;
        let trim_end = nonnegative_tick(element.get("trimEnd"), "element trimEnd")?;
        let source_duration = match element.get("sourceDuration") {
            Some(Value::Null) | None => None,
            Some(value) => Some(nonnegative_tick(Some(value), "element sourceDuration")?),
        };
        let (left_neighbor_bound, right_neighbor_bound) =
            neighbor_bounds(elements, track_id, &selected, start_time, end)?;
        members.push(GroupResizeMember {
            track_id: track_id.clone(),
            element_id: element_id.clone(),
            start_time,
            duration,
            trim_start,
            trim_end,
            source_duration,
            retime: matches!(element["type"].as_str(), Some("video" | "audio"))
                .then(|| element.get("retime").cloned())
                .flatten(),
            left_neighbor_bound,
            right_neighbor_bound,
        });
        targets.push(Target {
            location: *location,
            index,
            element,
        });
    }
    Ok(ResizePlan { members, targets })
}

fn parse_payload(
    payload: &Value,
) -> Result<(Vec<(String, String)>, ResizeSide, i64, bool), String> {
    let object = payload
        .as_object()
        .ok_or("resize payload must be an object")?;
    for key in object.keys() {
        if !matches!(
            key.as_str(),
            "payloadVersion" | "elements" | "side" | "deltaTime" | "ripplePolicy"
        ) {
            return Err(format!("unknown resize payload field: {key}"));
        }
    }
    if payload["payloadVersion"].as_i64() != Some(1) {
        return Err("resize payloadVersion must be exactly 1".into());
    }
    let side = match payload["side"].as_str() {
        Some("left") => ResizeSide::Left,
        Some("right") => ResizeSide::Right,
        _ => return Err("resize side must be left or right".into()),
    };
    let delta_time = payload["deltaTime"]
        .as_i64()
        .filter(|value| (-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(value))
        .ok_or("resize deltaTime must be a signed safe integer")?;
    let close_ripple = match payload.get("ripplePolicy") {
        None => false,
        Some(Value::String(policy)) if policy == "close" => true,
        Some(Value::String(policy)) if policy == "leave" => false,
        _ => return Err("resize ripplePolicy must be close or leave".into()),
    };
    let elements = payload["elements"]
        .as_array()
        .filter(|elements| (1..=10_000).contains(&elements.len()))
        .ok_or("resize elements must contain 1 through 10000 references")?;
    let mut seen = HashSet::with_capacity(elements.len());
    let mut references = Vec::with_capacity(elements.len());
    for reference in elements {
        let object = reference
            .as_object()
            .ok_or("resize element reference must be an object")?;
        if object.len() != 2 || !object.contains_key("trackId") || !object.contains_key("elementId")
        {
            return Err("resize element reference contains unknown fields".into());
        }
        let track_id = required_text(reference.get("trackId"), "resize trackId")?.to_owned();
        let element_id = required_text(reference.get("elementId"), "resize elementId")?.to_owned();
        if !seen.insert((track_id.clone(), element_id.clone())) {
            return Err(format!("duplicate resize target: {track_id}/{element_id}"));
        }
        references.push((track_id, element_id));
    }
    Ok((references, side, delta_time, close_ripple))
}

fn document_frame_rate(document: &Value) -> Result<FrameRate, String> {
    let timeline = document["timeline"]
        .as_object()
        .ok_or("document timeline missing")?;
    let numerator = timeline
        .get("frameRateNumerator")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or("document timeline frameRateNumerator must be a positive integer")?;
    let denominator = timeline
        .get("frameRateDenominator")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or("document timeline frameRateDenominator must be a positive integer")?;
    Ok(FrameRate::new(numerator, denominator))
}

fn scene_payload<'a>(document: &'a Value, scene_id: &str) -> Result<&'a Value, String> {
    let entries = document["scenes"]
        .as_array()
        .ok_or("document scenes must be an array")?;
    let mut matches = entries
        .iter()
        .filter(|entry| entry["sceneId"].as_str() == Some(scene_id));
    let Some(entry) = matches.next() else {
        return Err(format!("resize scene not found: {scene_id}"));
    };
    if matches.next().is_some() {
        return Err(format!("resize scene is ambiguous: {scene_id}"));
    }
    entry
        .get("payload")
        .map(|payload| payload.get("scenePayload").unwrap_or(payload))
        .ok_or("resize scene payload missing".into())
}

fn raw_scene_tracks(tracks: &Value) -> Result<Vec<(TrackLocation, &Value)>, String> {
    let tracks = tracks.as_object().ok_or("resize scene tracks missing")?;
    let main = tracks.get("main").ok_or("resize main track missing")?;
    let mut output = vec![(
        TrackLocation {
            group: "main",
            index: 0,
        },
        main,
    )];
    for group in ["overlay", "audio"] {
        if let Some(value) = tracks.get(group) {
            let values = value
                .as_array()
                .ok_or("resize track group must be an array")?;
            output.extend(
                values
                    .iter()
                    .enumerate()
                    .map(|(index, track)| (TrackLocation { group, index }, track)),
            );
        }
    }
    Ok(output)
}

fn raw_track_elements_mut(scene: &mut Value, location: TrackLocation) -> Option<&mut Vec<Value>> {
    let group = scene.get_mut("tracks")?.get_mut(location.group)?;
    let track = if location.group == "main" {
        group
    } else {
        group.as_array_mut()?.get_mut(location.index)?
    };
    track.get_mut("elements")?.as_array_mut()
}

fn neighbor_bounds(
    elements: &[Value],
    track_id: &str,
    selected: &HashSet<(&str, &str)>,
    start: i64,
    end: i64,
) -> Result<(Option<i64>, Option<i64>), String> {
    let mut left = None;
    let mut right = None;
    for element in elements {
        let Some(element_id) = element["id"].as_str() else {
            return Err("resize track element id must be a non-empty string".into());
        };
        if element_id.is_empty() {
            return Err("resize track element id must be a non-empty string".into());
        }
        if selected.contains(&(track_id, element_id)) {
            continue;
        }
        let candidate_start = nonnegative_tick(element.get("startTime"), "neighbor startTime")?;
        let candidate_duration = nonnegative_tick(element.get("duration"), "neighbor duration")?;
        let candidate_end = checked_end(candidate_start, candidate_duration, "neighbor interval")?;
        if candidate_end <= start {
            left = Some(left.map_or(candidate_end, |bound: i64| bound.max(candidate_end)));
        }
        if candidate_start >= end {
            right = Some(right.map_or(candidate_start, |bound: i64| bound.min(candidate_start)));
        }
    }
    Ok((left, right))
}

/// Apply authored timing fields without a whole-element schema round trip.
pub(crate) fn apply_timing_patch(
    original: &Value,
    payload: &Value,
    operation_id: &str,
) -> Result<Value, String> {
    let value = |field| nonnegative_tick(payload.get(field).or_else(|| original.get(field)), field);
    let start = value("startTime")?;
    let duration = value("duration")?;
    checked_end(start, duration, "element interval")?;
    let mut output = if payload.get("duration").is_some() || payload.get("trimStart").is_some() {
        apply_patch(
            original,
            start,
            duration,
            value("trimStart")?,
            value("trimEnd")?,
            operation_id,
        )?
    } else {
        original.clone()
    };
    let object = output
        .as_object_mut()
        .ok_or("timing target must be an object")?;
    for field in ["startTime", "duration", "trimStart", "trimEnd"] {
        if let Some(value) = payload.get(field) {
            object.insert(field.into(), value.clone());
        } else if original.get(field).is_none() {
            object.remove(field);
        }
    }
    Ok(output)
}

fn apply_patch(
    original: &Value,
    start_time: i64,
    duration: i64,
    trim_start: i64,
    trim_end: i64,
    operation_id: &str,
) -> Result<Value, String> {
    let old_duration = nonnegative_tick(original.get("duration"), "element duration")?;
    let old_trim_start = nonnegative_tick(original.get("trimStart"), "element trimStart")?;
    let mut draft: Map<String, Value> = original
        .as_object()
        .ok_or("resize target must be an object")?
        .clone();
    draft.insert("startTime".into(), Value::from(start_time));
    draft.insert("duration".into(), Value::from(duration));
    draft.insert("trimStart".into(), Value::from(trim_start));
    draft.insert("trimEnd".into(), Value::from(trim_end));
    if let Some(animations) = original.get("animations") {
        match crate::animation_domain::clamp_raw_animations(animations, duration, operation_id)? {
            Some(value) => {
                draft.insert("animations".into(), value);
            }
            None => {
                draft.remove("animations");
            }
        }
    }
    if original["type"].as_str() == Some("video")
        && original
            .get("movements")
            .and_then(Value::as_array)
            .is_some_and(|ranges| !ranges.is_empty())
        && (trim_start != old_trim_start || duration < old_duration)
    {
        let mut movements = original["movements"].clone();
        if trim_start > old_trim_start {
            let trim_delta = trim_start - old_trim_start;
            let timeline_delta = source_span_to_timeline(original, trim_delta, old_trim_start)?;
            if timeline_delta > 0 {
                let (_, right) = crate::movement_domain::split_raw_movements_at_time(
                    &movements,
                    timeline_delta,
                    &format!("{operation_id}:trim-start"),
                )?;
                movements = Value::Array(right);
            }
        } else if trim_start < old_trim_start {
            let trim_delta = old_trim_start - trim_start;
            let timeline_expansion = source_span_to_timeline(original, trim_delta, trim_start)?;
            if timeline_expansion > 0 {
                movements = shift_movement_start_times(&movements, timeline_expansion)?;
            }
        }
        if duration < old_duration
            && movements
                .as_array()
                .is_some_and(|ranges| !ranges.is_empty())
        {
            match crate::movement_domain::clip_raw_movements(
                &movements,
                duration,
                &format!("{operation_id}:duration"),
            )? {
                Some(value) => movements = value,
                None => movements = Value::Array(Vec::new()),
            }
        }
        if movements.as_array().is_some_and(|ranges| ranges.is_empty()) {
            draft.remove("movements");
        } else {
            draft.insert("movements".into(), movements);
        }
    }
    Ok(Value::Object(draft))
}

fn source_span_to_timeline(
    element: &Value,
    source_span: i64,
    source_start: i64,
) -> Result<i64, String> {
    let mapping =
        crate::compile_raw_retime(element.get("retime")).map_err(|error| error.to_string())?;
    let value = mapping.source_to_clip(source_span as f64, source_start as f64, 1.0);
    if !value.is_finite() || value < 0.0 || value.round() > MAX_SAFE_TICK as f64 {
        return Err("retime trim mapping exceeds the safe tick range".into());
    }
    Ok(value.round() as i64)
}

fn shift_movement_start_times(movements: &Value, offset: i64) -> Result<Value, String> {
    let ranges = movements.as_array().ok_or("movements must be an array")?;
    let mut shifted = Vec::with_capacity(ranges.len());
    for range in ranges {
        let start = range["startTime"]
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 0.0)
            .ok_or("movement startTime must be a finite non-negative number")?;
        if start + offset as f64 > MAX_SAFE_TICK as f64 {
            return Err("movement startTime exceeds the safe tick range".into());
        }
        let mut range = range.clone();
        range["startTime"] = match range["startTime"].as_i64() {
            Some(start) => Value::from(
                start
                    .checked_add(offset)
                    .filter(|value| *value <= MAX_SAFE_TICK)
                    .ok_or("movement startTime exceeds the safe tick range")?,
            ),
            None => Value::from(start + offset as f64),
        };
        shifted.push(range);
    }
    Ok(Value::Array(shifted))
}

fn required_text<'a>(value: Option<&'a Value>, field: &str) -> Result<&'a str, String> {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{field} must be a non-empty string"))
}

fn nonnegative_tick(value: Option<&Value>, field: &str) -> Result<i64, String> {
    value
        .and_then(Value::as_i64)
        .filter(|value| (0..=MAX_SAFE_TICK).contains(value))
        .ok_or_else(|| format!("{field} must be a non-negative safe integer"))
}

fn checked_end(start: i64, duration: i64, field: &str) -> Result<i64, String> {
    start
        .checked_add(duration)
        .filter(|value| *value <= MAX_SAFE_TICK)
        .ok_or_else(|| format!("{field} exceeds the safe tick range"))
}

#[cfg(test)]
mod tests {
    use super::{execute_resize, validate_resize_payload};
    use serde_json::{json, Value};

    fn document(scene: Value, numerator: i64, denominator: i64) -> Value {
        json!({"timeline":{"frameRateNumerator":numerator,"frameRateDenominator":denominator},"scenes":[{"sceneId":"scene","payload":{"scenePayload":scene,"wrapperExtension":{"keep":true}}}]})
    }

    fn scene(main: Value, overlay: Vec<Value>) -> Value {
        json!({"id":"scene","tracks":{"main":main,"overlay":overlay,"audio":[]},"extension":{"stable":true}})
    }

    fn track(id: &str, elements: Vec<Value>) -> Value {
        json!({"id":id,"elements":elements,"trackExtension":{"keep":true}})
    }

    fn element(id: &str, start: i64, duration: i64) -> Value {
        json!({"id":id,"type":"video","startTime":start,"duration":duration,"trimStart":0,"trimEnd":0,"sourceDuration":120000,"extension":{"keep":true}})
    }

    fn command(elements: Value, side: &str, delta: i64) -> Value {
        json!({"commandId":"resize-command","sceneId":"scene","payload":{"payloadVersion":1,"elements":elements,"side":side,"deltaTime":delta}})
    }

    #[test]
    fn payload_validation_rejects_unknown_duplicate_and_oversized_references() {
        let valid = json!({"payloadVersion":1,"elements":[{"trackId":"main","elementId":"clip"}],"side":"left","deltaTime":0});
        assert!(validate_resize_payload(&valid).is_ok());
        let mut unknown = valid.clone();
        unknown["fps"] = json!(30);
        assert!(validate_resize_payload(&unknown).is_err());
        let duplicate = json!({"payloadVersion":1,"elements":[{"trackId":"main","elementId":"clip"},{"trackId":"main","elementId":"clip"}],"side":"left","deltaTime":0});
        assert!(validate_resize_payload(&duplicate).is_err());
        let oversized = json!({"payloadVersion":1,"elements":(0..10_001).map(|index| json!({"trackId":"main","elementId":index.to_string()})).collect::<Vec<_>>(),"side":"left","deltaTime":0});
        assert!(validate_resize_payload(&oversized).is_err());
    }

    #[test]
    fn member_builder_ignores_nonmedia_retime_extensions() {
        let mut graphic = element("graphic", 0, 12000);
        graphic["type"] = json!("graphic");
        graphic["retime"] = json!({"future":"opaque-not-a-media-mapping"});
        let tracks = scene(track("main", vec![graphic]), vec![])["tracks"].clone();
        let input =
            json!({"tracks":tracks,"selectedElements":[{"trackId":"main","elementId":"graphic"}]});
        let members: Vec<Value> =
            serde_json::from_str(&super::build_resize_members_json(&input.to_string()).unwrap())
                .unwrap();
        assert!(members[0].get("retime").is_none());
    }
    #[test]
    fn resize_preserves_nonmedia_opaque_retime_without_compiling_it() {
        let mut graphic = element("graphic", 0, 12000);
        graphic["type"] = json!("graphic");
        graphic["retime"] = json!({"future":"opaque-not-a-media-mapping"});
        let source = document(scene(track("main", vec![graphic]), vec![]), 30, 1);
        let (_, output) = execute_resize(
            &source,
            &command(
                json!([{"trackId":"main","elementId":"graphic"}]),
                "right",
                4000,
            ),
        )
        .unwrap();
        let graphic = &output["tracks"]["main"]["elements"][0];
        assert_eq!(graphic["duration"], json!(16000));
        assert_eq!(
            graphic["retime"],
            json!({"future":"opaque-not-a-media-mapping"})
        );
    }

    #[test]
    fn multitrack_neighbors_bound_all_selected_members() {
        let source = document(
            scene(
                track(
                    "main",
                    vec![
                        element("main-target", 4000, 8000),
                        element("main-next", 16000, 1000),
                    ],
                ),
                vec![track(
                    "overlay",
                    vec![
                        element("overlay-target", 0, 10000),
                        element("overlay-next", 20000, 1000),
                    ],
                )],
            ),
            30,
            1,
        );
        let (_, output) = execute_resize(
            &source,
            &command(
                json!([
                    {"trackId":"main","elementId":"main-target"},
                    {"trackId":"overlay","elementId":"overlay-target"}
                ]),
                "right",
                9000,
            ),
        )
        .unwrap();
        assert_eq!(
            output["tracks"]["main"]["elements"][0]["duration"],
            json!(12000)
        );
        assert_eq!(
            output["tracks"]["overlay"][0]["elements"][0]["duration"],
            json!(14000)
        );
        assert_eq!(output["extension"], json!({"stable":true}));
    }

    #[test]
    fn fractional_document_fps_is_not_taken_from_payload() {
        let source = document(
            scene(track("main", vec![element("clip", 0, 10000)]), vec![]),
            30000,
            1001,
        );
        let mut resize = command(
            json!([{"trackId":"main","elementId":"clip"}]),
            "right",
            1234,
        );
        resize["payload"]["fps"] = json!(1);
        assert!(execute_resize(&source, &resize).is_err());
        resize["payload"].as_object_mut().unwrap().remove("fps");
        let (_, output) = execute_resize(&source, &resize).unwrap();
        assert_eq!(
            output["tracks"]["main"]["elements"][0]["duration"],
            json!(10000)
        );
    }

    #[test]
    fn retime_source_extent_controls_right_trim() {
        let mut clip = element("clip", 0, 60000);
        clip["trimEnd"] = json!(30000);
        clip["sourceDuration"] = json!(150000);
        clip["retime"] = json!({"rate":2,"extension":{"keep":true}});
        let source = document(scene(track("main", vec![clip]), vec![]), 30, 1);
        let (_, output) = execute_resize(
            &source,
            &command(
                json!([{"trackId":"main","elementId":"clip"}]),
                "right",
                600000,
            ),
        )
        .unwrap();
        let clip = &output["tracks"]["main"]["elements"][0];
        assert_eq!(clip["duration"], json!(75000));
        assert_eq!(clip["trimEnd"], json!(0));
        assert_eq!(clip["retime"]["extension"], json!({"keep":true}));
    }

    #[test]
    fn shortening_clips_animation_and_movement_dependencies() {
        let mut clip = element("clip", 0, 12000);
        clip["animations"] = json!({"params.gain":{"keys":[{"id":"key","time":0,"value":0},{"id":"late","time":12000,"value":1}],"extension":true}});
        clip["movements"] = json!([{"id":"move","presetId":"p","label":"label","startTime":0,"duration":12000,"curveStart":0.25,"curveEnd":0.75,"channels":{"future.channel":[{"time":0,"value":2,"opaqueKey":{"a":1}},{"time":1,"value":10}]},"params":{"mode":"hold"},"opaque":{"nested":[1,{"x":false}]}}]);
        let source = document(scene(track("main", vec![clip]), vec![]), 30, 1);
        let (_, output) = execute_resize(
            &source,
            &command(
                json!([{"trackId":"main","elementId":"clip"}]),
                "right",
                -8000,
            ),
        )
        .unwrap();
        let clip = &output["tracks"]["main"]["elements"][0];
        assert_eq!(clip["duration"], json!(4000));
        assert_eq!(
            clip["animations"]["params.gain"]["keys"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["time"],
            json!(4000)
        );
        assert_eq!(clip["movements"][0]["duration"], json!(4000));
        assert_eq!(
            clip["movements"][0]["opaque"],
            json!({"nested":[1,{"x":false}]})
        );
    }

    #[test]
    fn left_trim_splits_then_shifts_video_movement_ranges() {
        let movement = json!([{"id":"move","presetId":"p","label":"label","startTime":0,"duration":12000,"curveStart":0.25,"curveEnd":0.75,"channels":{"future.channel":[{"time":0,"value":2},{"time":1,"value":10}]},"params":{"mode":"hold"},"opaque":{"keep":true}}]);
        let mut trimmed = element("clip", 0, 12000);
        trimmed["movements"] = movement;
        let trimmed_source = document(scene(track("main", vec![trimmed]), vec![]), 30, 1);
        let (_, trimmed) = execute_resize(
            &trimmed_source,
            &command(json!([{"trackId":"main","elementId":"clip"}]), "left", 8000),
        )
        .unwrap();
        let trimmed_range = &trimmed["tracks"]["main"]["elements"][0]["movements"][0];
        assert_eq!(trimmed_range["startTime"], json!(0));
        assert_eq!(trimmed_range["duration"], json!(4000));
        assert_eq!(trimmed_range["opaque"], json!({"keep":true}));

        let mut expanded = element("clip", 8000, 4000);
        expanded["trimStart"] = json!(8000);
        expanded["movements"] = json!([{"id":"move","presetId":"p","label":"label","startTime":0,"duration":4000,"curveStart":0.25,"curveEnd":0.75,"channels":{"future.channel":[{"time":0,"value":2},{"time":1,"value":10}]},"params":{"mode":"hold"},"opaque":{"keep":true}}]);
        let expanded_source = document(scene(track("main", vec![expanded]), vec![]), 30, 1);
        let (_, expanded) = execute_resize(
            &expanded_source,
            &command(
                json!([{"trackId":"main","elementId":"clip"}]),
                "left",
                -4000,
            ),
        )
        .unwrap();
        let expanded_range = &expanded["tracks"]["main"]["elements"][0]["movements"][0];
        assert_eq!(expanded_range["startTime"], json!(4000));
        assert_eq!(expanded_range["duration"], json!(4000));
        assert_eq!(expanded_range["opaque"], json!({"keep":true}));
    }

    #[test]
    fn late_missing_target_rejects_without_mutating_source() {
        let source = document(
            scene(track("main", vec![element("clip", 0, 10000)]), vec![]),
            30,
            1,
        );
        let before = source.clone();
        assert!(execute_resize(
            &source,
            &command(
                json!([
                    {"trackId":"main","elementId":"clip"},
                    {"trackId":"main","elementId":"missing"}
                ]),
                "right",
                4000
            )
        )
        .is_err());
        assert_eq!(source, before);
    }
}
