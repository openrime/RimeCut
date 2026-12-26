//! Timeline evaluation: which elements are active at a given tick, in
//! stable render order — the Rust mirror of the collection phase in
//! `apps/web/src/services/renderer/scene-builder.ts`
//! (`getVisibleSortedElements`) plus the time-window predicate from
//! `frame-descriptor.ts` (`collectNode`).
//!
//! Geometry and parameter resolution share the canonical animation-domain
//! and movement evaluators with edit/WASM paths. `resolve_scene_state` emits
//! sampled values so hosts do not need a second interpretation of a scene.
use std::collections::HashMap;
use time::CompiledMovementTrack;

use serde_json::{json, Map, Value};

use crate::animation_color::{format_animation_color, parse_animation_color};
use crate::animation_domain::scalar_value_at;
use crate::schema::{TScene, TimelineElement};
use crate::{compile_raw_retime, MediaTime};

/// Render order across tracks: overlay tracks render **above** the main
/// video track (scene-builder appends main-track contributions first,
/// then overlay z-order top→bottom), audio is timing-only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum RenderLayer {
    Main,
    Overlay,
}

/// An element resolved as active at a tick, with its addressing context.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedElement {
    pub track_id: String,
    pub track_type: &'static str,
    /// `RenderLayer::Main` for the main video track, `Overlay` otherwise.
    pub layer: RenderLayer,
    /// Index inside the owning track (post-filter position).
    pub index: usize,
    /// Global sort key: layer, then overlay stack position, then track
    /// index — items lower in `SceneTracks.overlay` render on top.
    pub z: u32,
    pub element: TimelineElement,
}

/// Element local time: how far into the element's own trimmed window the
/// tick falls. `None` when the tick is outside `[start, start + duration)`.
pub fn element_local_time(element: &TimelineElement, tick: MediaTime) -> Option<MediaTime> {
    let base = element.base();
    if element.hidden() {
        return None;
    }
    let start = base.start_time;
    let end = start.saturating_add(base.duration);
    if tick < start || tick >= end {
        return None;
    }
    // Local time is measured from the trimmed in-point: a viewer joining
    // at `start_time` sees source content from `trim_start` onward.
    Some(tick - start + base.trim_start)
}

/// Is the element's time window active at `tick`? Ignores `hidden`.
pub fn element_is_active(element: &TimelineElement, tick: MediaTime) -> bool {
    let base = element.base();
    tick >= base.start_time && tick < base.start_time.saturating_add(base.duration)
}

/// Resolve every element active at `tick`, in render order.
///
/// Mirrors the web renderer's stack exactly (`scene-builder.ts`
/// `buildScene`): bottom-to-top order is main track, then overlay
/// tracks in **reverse** list order — the overlay listed **first** in
/// `SceneTracks.overlay` renders **on top**. Within a track, elements
/// are sorted by `(startTime, id)` (`getVisibleSortedElements`).
pub fn resolve_active_elements(scene: &TScene, tick: MediaTime) -> Vec<ResolvedElement> {
    let mut resolved = Vec::new();

    // Main track first (bottom layer).
    let main = scene.main_track();
    if !main.hidden {
        let mut elements: Vec<&TimelineElement> = main
            .elements
            .iter()
            .filter(|element| !element.hidden())
            .filter(|element| element_local_time(element, tick).is_some())
            .collect();
        elements.sort_by_key(|element| (element.base().start_time, element.base().id.clone()));
        for (index, element) in elements.into_iter().enumerate() {
            resolved.push(ResolvedElement {
                track_id: main.id.clone(),
                track_type: "video",
                layer: RenderLayer::Main,
                index,
                z: index as u32,
                element: element.clone(),
            });
        }
    }
    // Overlay tracks above; earlier list entries render later (on top).
    for track in scene.tracks.overlay.iter().rev() {
        if track.hidden() {
            continue;
        }
        let mut elements: Vec<&TimelineElement> = track
            .elements()
            .iter()
            .filter(|element| !element.hidden())
            .filter(|element| element_local_time(element, tick).is_some())
            .collect();
        elements.sort_by_key(|element| (element.base().start_time, element.base().id.clone()));
        for (index, element) in elements.into_iter().enumerate() {
            let z = resolved.len() as u32;
            resolved.push(ResolvedElement {
                track_id: track.id().to_string(),
                track_type: track.type_tag(),
                layer: RenderLayer::Overlay,
                index,
                z,
                element: element.clone(),
            });
        }
    }
    resolved
}

/// Audio elements active at `tick` (for hosts that schedule audio
/// separately). Includes elements on the main track only when their
/// source-audio flag is enabled; the audio-track list is authoritative.
pub fn resolve_audio(scene: &TScene, tick: MediaTime) -> Vec<(String, TimelineElement)> {
    let mut out = Vec::new();
    for track in scene.tracks.audio.iter() {
        for element in track.elements() {
            if element_is_active(element, tick) && !element.hidden() {
                out.push((track.id().to_string(), element.clone()));
            }
        }
    }
    for element in scene.main_track().elements.iter() {
        if !element_is_active(element, tick) {
            continue;
        }
        if let TimelineElement::Video(video) = element {
            if video.is_source_audio_enabled.unwrap_or(true) && !element.hidden() {
                out.push((scene.main_track().id.clone(), element.clone()));
            }
        }
    }
    out
}

const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;

#[derive(Clone, Copy)]
struct RawSceneElement<'a> {
    value: &'a Value,
    id: &'a str,
    kind: &'a str,
    start_time: MediaTime,
    duration: MediaTime,
    trim_start: MediaTime,
}

struct RawSceneTrack<'a> {
    id: &'a str,
    kind: &'a str,
    hidden: bool,
    muted: bool,
    elements: Vec<RawSceneElement<'a>>,
    transitions: Vec<RawSceneTransition<'a>>,
}

struct RawSceneTransition<'a> {
    value: &'a Value,
    id: &'a str,
    kind: &'a str,
    duration: MediaTime,
    element_a_id: &'a str,
    element_b_id: &'a str,
}

fn scene_state_error(anchor: &str, reason: impl AsRef<str>) -> String {
    format!("resolve scene state: {anchor}: {}", reason.as_ref())
}

fn scene_state_object<'a>(
    value: &'a Value,
    anchor: &str,
) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| scene_state_error(anchor, "must be an object"))
}

fn scene_state_string<'a>(
    object: &'a Map<String, Value>,
    field: &str,
    anchor: &str,
) -> Result<&'a str, String> {
    object
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| scene_state_error(anchor, format!("{field} must be a non-empty string")))
}

fn scene_state_bool(
    object: &Map<String, Value>,
    field: &str,
    anchor: &str,
    default: bool,
) -> Result<bool, String> {
    match object.get(field) {
        None => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(scene_state_error(
            anchor,
            format!("{field} must be a boolean"),
        )),
    }
}

fn scene_state_tick(
    object: &Map<String, Value>,
    field: &str,
    anchor: &str,
    allow_negative: bool,
) -> Result<MediaTime, String> {
    let tick = object
        .get(field)
        .and_then(Value::as_i64)
        .ok_or_else(|| scene_state_error(anchor, format!("{field} must be an integer tick")))?;
    if tick.unsigned_abs() > MAX_SAFE_TICK as u64 {
        return Err(scene_state_error(
            anchor,
            format!("{field} must be a safe integer tick"),
        ));
    }
    if !allow_negative && tick < 0 {
        return Err(scene_state_error(
            anchor,
            format!("{field} must not be negative"),
        ));
    }
    Ok(tick)
}

fn scene_state_end(
    start: MediaTime,
    duration: MediaTime,
    anchor: &str,
) -> Result<MediaTime, String> {
    let end = start
        .checked_add(duration)
        .ok_or_else(|| scene_state_error(anchor, "time window overflows"))?;
    if end.unsigned_abs() > MAX_SAFE_TICK as u64 {
        return Err(scene_state_error(
            anchor,
            "time window exceeds safe tick range",
        ));
    }
    Ok(end)
}

fn scene_state_computed_tick(
    tick: MediaTime,
    anchor: &str,
    field: &str,
) -> Result<MediaTime, String> {
    if tick.unsigned_abs() > MAX_SAFE_TICK as u64 {
        return Err(scene_state_error(
            anchor,
            format!("{field} exceeds safe tick range"),
        ));
    }
    Ok(tick)
}

fn scene_state_element<'a>(
    value: &'a Value,
    track_kind: &str,
    index: usize,
    track_id: &str,
) -> Result<RawSceneElement<'a>, String> {
    let anchor = format!("track {track_id} element {index}");
    let object = scene_state_object(value, &anchor)?;
    let id = scene_state_string(object, "id", &anchor)?;
    let kind = scene_state_string(object, "type", &anchor)?;
    let valid_kind = match track_kind {
        "video" => matches!(kind, "video" | "image" | "template-clip"),
        "text" => kind == "text",
        "graphic" => matches!(kind, "sticker" | "graphic" | "gauge"),
        "effect" => kind == "effect",
        "audio" => kind == "audio",
        _ => false,
    };
    if !valid_kind {
        return Err(scene_state_error(
            &anchor,
            format!("element type {kind:?} is not valid on {track_kind:?} track"),
        ));
    }
    scene_state_object(
        object
            .get("params")
            .ok_or_else(|| scene_state_error(&anchor, "params is required"))?,
        &anchor,
    )?;
    let start_time = scene_state_tick(object, "startTime", &anchor, true)?;
    let duration = scene_state_tick(object, "duration", &anchor, false)?;
    let trim_start = scene_state_tick(object, "trimStart", &anchor, false)?;
    scene_state_tick(object, "trimEnd", &anchor, false)?;
    scene_state_bool(object, "hidden", &anchor, false)?;
    scene_state_end(start_time, duration, &anchor)?;
    Ok(RawSceneElement {
        value,
        id,
        kind,
        start_time,
        duration,
        trim_start,
    })
}

fn scene_state_transition<'a>(
    value: &'a Value,
    index: usize,
    track_id: &str,
) -> Result<Option<RawSceneTransition<'a>>, String> {
    let anchor = format!("track {track_id} transition {index}");
    let object = scene_state_object(value, &anchor)?;
    if !object.contains_key("enabled") {
        return Err(scene_state_error(&anchor, "enabled is required"));
    }
    let enabled = scene_state_bool(object, "enabled", &anchor, false)?;
    if !enabled {
        return Ok(None);
    }
    scene_state_object(
        object
            .get("params")
            .ok_or_else(|| scene_state_error(&anchor, "params is required"))?,
        &anchor,
    )?;
    Ok(Some(RawSceneTransition {
        value,
        id: scene_state_string(object, "id", &anchor)?,
        kind: scene_state_string(object, "type", &anchor)?,
        duration: scene_state_tick(object, "duration", &anchor, false)?,
        element_a_id: scene_state_string(object, "elementAId", &anchor)?,
        element_b_id: scene_state_string(object, "elementBId", &anchor)?,
    }))
}

fn scene_state_track<'a>(
    value: &'a Value,
    expected_kind: Option<&str>,
    index: usize,
    section: &str,
) -> Result<RawSceneTrack<'a>, String> {
    let anchor = format!("tracks.{section}[{index}]");
    let object = scene_state_object(value, &anchor)?;
    let id = scene_state_string(object, "id", &anchor)?;
    let kind = scene_state_string(object, "type", &anchor)?;
    if !matches!(kind, "video" | "text" | "graphic" | "effect" | "audio") {
        return Err(scene_state_error(
            &anchor,
            format!("unsupported track type {kind:?}"),
        ));
    }
    if let Some(expected_kind) = expected_kind {
        if kind != expected_kind {
            return Err(scene_state_error(
                &anchor,
                format!("must have type {expected_kind:?}"),
            ));
        }
    }
    let elements_value = object
        .get("elements")
        .ok_or_else(|| scene_state_error(&anchor, "elements is required"))?;
    let elements = elements_value
        .as_array()
        .ok_or_else(|| scene_state_error(&anchor, "elements must be an array"))?
        .iter()
        .enumerate()
        .map(|(element_index, element)| scene_state_element(element, kind, element_index, id))
        .collect::<Result<Vec<_>, _>>()?;
    let transitions = match object.get("transitions") {
        None => Vec::new(),
        Some(Value::Array(transitions)) if kind == "video" => transitions
            .iter()
            .enumerate()
            .map(|(transition_index, transition)| {
                scene_state_transition(transition, transition_index, id)
            })
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .flatten()
            .collect(),
        Some(Value::Array(_)) => {
            return Err(scene_state_error(
                &anchor,
                "transitions are only valid on video tracks",
            ));
        }
        Some(_) => return Err(scene_state_error(&anchor, "transitions must be an array")),
    };
    Ok(RawSceneTrack {
        id,
        kind,
        hidden: scene_state_bool(object, "hidden", &anchor, false)?,
        muted: scene_state_bool(object, "muted", &anchor, false)?,
        elements,
        transitions,
    })
}

fn scene_state_source_time(
    element: RawSceneElement<'_>,
    local_time: MediaTime,
) -> Result<Value, String> {
    let source_time = if matches!(element.kind, "video" | "audio") {
        let mapped = compile_raw_retime(element.value.get("retime"))
            .map_err(|error| scene_state_error(element.id, error.to_string()))?
            .clip_to_source(local_time as f64, element.trim_start as f64, 1.0);
        element.trim_start as f64 + mapped
    } else {
        // Visual overlays have no decoder source mapping in `resolve.ts`.
        local_time as f64
    };
    if !source_time.is_finite() || source_time.abs() > MAX_SAFE_TICK as f64 {
        return Err(scene_state_error(
            element.id,
            "retime source time exceeds safe tick range",
        ));
    }
    if source_time.fract() == 0.0 {
        return Ok(Value::from(source_time as i64));
    }
    serde_json::Number::from_f64(source_time)
        .map(Value::Number)
        .ok_or_else(|| scene_state_error(element.id, "retime source time is not finite"))
}

fn scene_state_transition_value(
    transition: &RawSceneTransition<'_>,
    start_time: MediaTime,
    end_time: MediaTime,
    time: MediaTime,
) -> Result<Value, String> {
    let object = scene_state_object(transition.value, transition.id)?;
    Ok(json!({
        "id": transition.id,
        "type": transition.kind,
        "duration": transition.duration,
        "params": object["params"].clone(),
        "elementAId": transition.element_a_id,
        "elementBId": transition.element_b_id,
        "startTime": start_time,
        "endTime": end_time,
        "progress": if transition.duration == 0 {
            0.0
        } else {
            (time - start_time) as f64 / transition.duration as f64
        },
    }))
}

fn scene_state_local_time(element: RawSceneElement<'_>, time: MediaTime) -> MediaTime {
    if time <= element.start_time {
        0
    } else {
        (time - element.start_time).min(element.duration)
    }
}

pub(crate) fn authored_intrinsic_dimensions(element: &Value) -> Option<(f64, f64)> {
    let width = element.get("intrinsicWidth")?.as_f64()?;
    let height = element.get("intrinsicHeight")?.as_f64()?;
    (width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0)
        .then_some((width, height))
}

fn finite_json_number(value: Option<&Value>, fallback: f64, anchor: &str) -> Result<f64, String> {
    match value {
        None | Some(Value::Null) => Ok(fallback),
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| scene_state_error(anchor, "parameter must be a finite number")),
        Some(_) => Err(scene_state_error(anchor, "parameter must be a number")),
    }
}

fn json_number(value: f64, anchor: &str) -> Result<Value, String> {
    if !value.is_finite() {
        return Err(scene_state_error(anchor, "sampled parameter is not finite"));
    }
    serde_json::Number::from_f64(value)
        .map(Value::Number)
        .ok_or_else(|| scene_state_error(anchor, "sampled parameter is not finite"))
}

fn discrete_channel_value(channel: &Value, time: MediaTime, fallback: &Value) -> Value {
    channel
        .get("keys")
        .and_then(Value::as_array)
        .and_then(|keys| {
            keys.iter()
                .filter(|key| {
                    key.get("time")
                        .and_then(Value::as_i64)
                        .is_some_and(|t| t <= time)
                })
                .max_by_key(|key| key.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN))
                .and_then(|key| key.get("value"))
                .cloned()
        })
        .unwrap_or_else(|| fallback.clone())
}

fn sample_animation_path(
    animations: Option<&Value>,
    path: &str,
    base: &Value,
    time: MediaTime,
    anchor: &str,
) -> Result<Value, String> {
    let Some(channel) = animations
        .and_then(Value::as_object)
        .and_then(|map| map.get(path))
    else {
        return Ok(base.clone());
    };
    if base.is_number() {
        return json_number(
            scalar_value_at(channel, time, finite_json_number(Some(base), 0.0, anchor)?)
                .map_err(|error| scene_state_error(anchor, error))?,
            anchor,
        );
    }
    if base.is_string()
        && channel.get("r").is_some()
        && channel.get("g").is_some()
        && channel.get("b").is_some()
        && channel.get("a").is_some()
    {
        let mut linear = parse_animation_color(base.as_str().unwrap_or_default())
            .map_err(|error| scene_state_error(anchor, error))?;
        for (index, component) in ["r", "g", "b", "a"].iter().enumerate() {
            linear[index] = scalar_value_at(&channel[*component], time, linear[index])
                .map_err(|error| scene_state_error(anchor, error))?;
        }
        return Ok(Value::String(
            format_animation_color(linear).map_err(|error| scene_state_error(anchor, error))?,
        ));
    }
    if base.is_string() || base.is_boolean() {
        return Ok(discrete_channel_value(channel, time, base));
    }
    Ok(base.clone())
}

fn sample_param_map(
    base: &Map<String, Value>,
    animations: Option<&Value>,
    path_prefix: &str,
    time: MediaTime,
    anchor: &str,
) -> Result<Map<String, Value>, String> {
    let mut sampled = base.clone();
    for (key, value) in base {
        let path = format!("{path_prefix}{key}");
        sampled.insert(
            key.clone(),
            sample_animation_path(animations, &path, value, time, anchor)?,
        );
    }
    Ok(sampled)
}

fn mask_value_range(kind: &str, key: &str) -> Option<(f64, f64)> {
    match key {
        "centerX" | "centerY" => Some((-1.0, 1.0)),
        "rotation" => Some((0.0, 360.0)),
        "scale" if kind != "split" => Some((0.01, 5.0)),
        "feather" => Some((0.0, 1000.0)),
        "strokeWidth" => Some((0.0, 100.0)),
        "width" | "height"
            if matches!(
                kind,
                "rectangle" | "ellipse" | "heart" | "diamond" | "star" | "cinematic-bars"
            ) =>
        {
            Some((0.01, f64::INFINITY))
        }
        "fontSize" if kind == "text" => Some((5.0, 300.0)),
        "letterSpacing" if kind == "text" => Some((-100.0, 500.0)),
        "lineHeight" if kind == "text" => Some((0.1, 10.0)),
        _ => None,
    }
}
fn sample_movement_value(
    track: &CompiledMovementTrack,
    path: &str,
    time: MediaTime,
    base: &Value,
    anchor: &str,
) -> Result<Option<Value>, String> {
    if base.is_number() || base.is_null() {
        if let Some(value) = track.evaluate(path, time, None) {
            return json_number(value, anchor).map(Some);
        }
    }
    track
        .evaluate_discrete(path, time)
        .map(|value| {
            serde_json::to_value(value)
                .map_err(|error| scene_state_error(anchor, error.to_string()))
        })
        .transpose()
}

fn sample_element_params(
    element: RawSceneElement<'_>,
    local_time: MediaTime,
) -> Result<Value, String> {
    let object = scene_state_object(element.value, element.id)?;
    let base_params = scene_state_object(
        object
            .get("params")
            .ok_or_else(|| scene_state_error(element.id, "params is required"))?,
        element.id,
    )?;
    let animations = object.get("animations");
    // Movement and animation share the element-local clock; movement overrides the animation fallback.
    let movement_track = match object.get("movements") {
        None | Some(Value::Null) => None,
        Some(Value::Array(ranges)) if ranges.is_empty() => None,
        Some(Value::Array(ranges)) => {
            let decoded = ranges
                .iter()
                .map(crate::movement_domain::decode_raw_float_movement)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| {
                    scene_state_error(element.id, format!("invalid movements: {error}"))
                })?;
            Some(CompiledMovementTrack::from_float_ranges(decoded))
        }
        Some(_) => return Err(scene_state_error(element.id, "movements must be an array")),
    };
    let mut params = sample_param_map(base_params, animations, "", local_time, element.id)?;
    let paths = [
        ("transform.positionX", 0.0),
        ("transform.positionY", 0.0),
        ("transform.scaleX", 1.0),
        ("transform.scaleY", 1.0),
        ("transform.rotate", 0.0),
        ("opacity", 1.0),
        ("volume", 0.0),
    ];
    for (path, fallback) in paths {
        let base = finite_json_number(params.get(path), fallback, element.id)?;
        let animated = sample_animation_path(
            animations,
            path,
            &json_number(base, element.id)?,
            local_time,
            element.id,
        )?;
        params.insert(path.to_string(), animated);
        if let Some(track) = &movement_track {
            if let Some(value) = sample_movement_value(
                track,
                path,
                local_time,
                params.get(path).unwrap_or(&Value::Null),
                element.id,
            )? {
                params.insert(path.to_string(), value);
            }
        }
    }
    for key in base_params.keys() {
        let path = format!("params.{key}");
        if animations
            .and_then(Value::as_object)
            .and_then(|map| map.get(&path))
            .is_some()
        {
            let value = sample_animation_path(
                animations,
                &path,
                params.get(key).unwrap_or(&Value::Null),
                local_time,
                element.id,
            )?;
            params.insert(key.clone(), value);
        }
        if let Some(track) = &movement_track {
            if let Some(value) = sample_movement_value(
                track,
                key,
                local_time,
                params.get(key).unwrap_or(&Value::Null),
                element.id,
            )? {
                params.insert(key.clone(), value);
            }
        }
    }
    if let Some(track) = &movement_track {
        for range in &track.ranges {
            for path in range.channels.keys().chain(range.params.keys()) {
                let base = params.get(path).unwrap_or(&Value::Null);
                if let Some(value) =
                    sample_movement_value(track, path, local_time, base, element.id)?
                {
                    params.insert(path.clone(), value);
                }
            }
        }
    }
    let mut result = Map::new();
    result.insert("params".into(), Value::Object(params));
    for (field, prefix, output) in [
        ("effects", "effects.", "effectParams"),
        ("masks", "masks.", "maskParams"),
    ] {
        let mut resolved = Map::new();
        if let Some(items) = object.get(field).and_then(Value::as_array) {
            for item in items {
                let item_obj = scene_state_object(item, element.id)?;
                let id = scene_state_string(item_obj, "id", element.id)?;
                let empty = Value::Object(Map::new());
                let base =
                    scene_state_object(item_obj.get("params").unwrap_or(&empty), element.id)?;
                let mut values = sample_param_map(
                    base,
                    animations,
                    &format!("{prefix}{id}.params."),
                    local_time,
                    element.id,
                )?;
                if field == "masks"
                    && item_obj.get("type").and_then(Value::as_str) == Some("freeform")
                {
                    if let Some(points) = values.get_mut("path").and_then(Value::as_array_mut) {
                        for point in points {
                            let Some(point_id) =
                                point.get("id").and_then(Value::as_str).map(str::to_owned)
                            else {
                                continue;
                            };
                            for component in ["x", "y", "inX", "inY", "outX", "outY"] {
                                let Some(base_value) = point.get(component).cloned() else {
                                    continue;
                                };
                                let path = format!("masks.{id}.params.path.{point_id}.{component}");
                                let sampled = sample_animation_path(
                                    animations,
                                    &path,
                                    &base_value,
                                    local_time,
                                    element.id,
                                )?;
                                if let Some(point) = point.as_object_mut() {
                                    point.insert(component.into(), sampled);
                                }
                            }
                        }
                    }
                }
                if let Some(track) = &movement_track {
                    for key in base.keys() {
                        let movement_path = format!("{prefix}{id}.params.{key}");
                        if let Some(value) = sample_movement_value(
                            track,
                            &movement_path,
                            local_time,
                            values.get(key).unwrap_or(&Value::Null),
                            element.id,
                        )? {
                            values.insert(key.clone(), value);
                        }
                    }
                }
                if field == "masks" {
                    let kind = item_obj
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    for (key, value) in values.iter_mut() {
                        let path = format!("masks.{id}.params.{key}");
                        let animated = animations
                            .and_then(Value::as_object)
                            .and_then(|map| map.get(&path))
                            .is_some();
                        let moved = movement_track.as_ref().is_some_and(|track| {
                            track.ranges.iter().any(|range| {
                                range.channels.contains_key(&path)
                                    || range.params.contains_key(&path)
                            })
                        });
                        if !animated && !moved {
                            continue;
                        }
                        if let Some((min, max)) = mask_value_range(kind, key) {
                            if let Some(number) = value.as_f64() {
                                *value = json!(number.clamp(min, max));
                            }
                        }
                    }
                }
                resolved.insert(id.to_string(), Value::Object(values));
            }
        }
        result.insert(output.into(), Value::Object(resolved));
    }
    Ok(Value::Object(result))
}

#[derive(Clone, Copy)]
struct SceneQuad {
    center_x: f64,
    center_y: f64,
    width: f64,
    height: f64,
    rotation_degrees: f64,
    flip_x: bool,
    flip_y: bool,
}

fn scene_state_quad(
    element: RawSceneElement<'_>,
    track_id: &str,
    sampled: &Map<String, Value>,
    canvas_width: f64,
    canvas_height: f64,
    position_scale: f64,
    media_source_dims: Option<&HashMap<String, (f64, f64)>>,
    source_rotations: Option<&HashMap<String, f64>>,
    element_source_dims: Option<&HashMap<String, HashMap<String, (f64, f64)>>>,
) -> Result<SceneQuad, String> {
    let params = sampled
        .get("params")
        .and_then(Value::as_object)
        .ok_or_else(|| scene_state_error(element.id, "sampled params must contain params"))?;
    let position_x = finite_json_number(params.get("transform.positionX"), 0.0, element.id)?;
    let position_y = finite_json_number(params.get("transform.positionY"), 0.0, element.id)?;
    let scale_x = finite_json_number(params.get("transform.scaleX"), 1.0, element.id)?;
    let scale_y = finite_json_number(params.get("transform.scaleY"), 1.0, element.id)?;
    let rotate = finite_json_number(params.get("transform.rotate"), 0.0, element.id)?;
    let element_object = scene_state_object(element.value, element.id)?;
    let media_id = element_object.get("mediaId").and_then(Value::as_str);
    let positive = |width: f64, height: f64| {
        width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0
    };
    // Per-element overrides own two cases the payload alone cannot express:
    // a pre-transform pass materializes a canvas-sized texture (so contain-fit
    // must use the frame dimensions), and host-resolved gauge/sticker intrinsic
    // dimensions replace the generic square design space.
    let override_dims = element_source_dims
        .and_then(|dims| dims.get(track_id)?.get(element.id).copied())
        .filter(|(width, height)| positive(*width, *height));
    let (source_width, source_height) = override_dims
        .or_else(|| {
            // Gauge `mediaId` addresses the telemetry source, never the
            // rasterized gauge bitmap, so intrinsic design dimensions win.
            matches!(element.kind, "graphic" | "sticker" | "gauge")
                .then(|| authored_intrinsic_dimensions(element.value))
                .flatten()
        })
        .or_else(|| {
            if matches!(element.kind, "graphic" | "sticker" | "gauge") {
                None
            } else {
                media_id
                    .and_then(|id| media_source_dims.and_then(|dims| dims.get(id).copied()))
                    .filter(|(width, height)| positive(*width, *height))
            }
        })
        .unwrap_or_else(|| {
            if matches!(element.kind, "graphic" | "sticker" | "gauge") {
                (512.0, 512.0)
            } else {
                (canvas_width, canvas_height)
            }
        });
    let raw_source_rotation = if element.kind == "video" {
        media_id
            .and_then(|id| source_rotations.and_then(|rotations| rotations.get(id).copied()))
            .filter(|rotation| rotation.is_finite())
            .unwrap_or(0.0)
    } else {
        0.0
    };
    let source_rotation = ((raw_source_rotation % 360.0) + 360.0) % 360.0;
    // Fit the displayed source bounds, but keep the quad in coded axes:
    // the renderer applies source rotation through rotation_degrees below.
    let (fit_width, fit_height) = if source_rotation == 90.0 || source_rotation == 270.0 {
        (source_height, source_width)
    } else {
        (source_width, source_height)
    };
    let contain_scale = (canvas_width / fit_width).min(canvas_height / fit_height);
    let scaled_width = source_width * contain_scale * scale_x;
    let scaled_height = source_height * contain_scale * scale_y;
    let mut rotation_degrees = rotate;
    let mut flip_x = scaled_width < 0.0;
    let mut flip_y = scaled_height < 0.0;
    if source_rotation == 180.0 {
        flip_x = !flip_x;
        flip_y = !flip_y;
    } else if source_rotation == 90.0 || source_rotation == 270.0 {
        rotation_degrees += source_rotation;
    }
    Ok(SceneQuad {
        center_x: canvas_width / 2.0 + position_x * position_scale,
        center_y: canvas_height / 2.0 + position_y * position_scale,
        width: scaled_width.abs(),
        height: scaled_height.abs(),
        rotation_degrees,
        flip_x,
        flip_y,
    })
}

fn scene_state_mask_recipe(
    element: RawSceneElement<'_>,
    sampled: &Map<String, Value>,
    quad: SceneQuad,
) -> Result<Option<Value>, String> {
    let element_object = scene_state_object(element.value, element.id)?;
    let Some(mask) = element_object
        .get("masks")
        .and_then(Value::as_array)
        .and_then(|masks| masks.first())
    else {
        return Ok(None);
    };
    let mask_object = scene_state_object(mask, element.id)?;
    let mask_type = mask_object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !matches!(mask_type, "rectangle" | "ellipse") {
        return Ok(None);
    }
    let mask_id = mask_object
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| scene_state_error(element.id, "mask id must be a non-empty string"))?;
    let base_params = mask_object
        .get("params")
        .and_then(Value::as_object)
        .ok_or_else(|| scene_state_error(element.id, "mask params must be an object"))?;
    let sampled_params = sampled
        .get("maskParams")
        .and_then(Value::as_object)
        .and_then(|masks| masks.get(mask_id))
        .and_then(Value::as_object);
    let param = |key: &str| {
        sampled_params
            .and_then(|params| params.get(key))
            .or_else(|| base_params.get(key))
    };
    // Feather and strokeWidth intentionally require an authored/sample numeric
    // zero, matching the TS strict equality checks in buildMaskArtifacts.
    if param("feather").and_then(Value::as_f64) != Some(0.0)
        || param("strokeWidth").and_then(Value::as_f64) != Some(0.0)
    {
        return Ok(None);
    }
    let rotation = finite_json_number(param("rotation"), 0.0, element.id)?;
    if rotation != 0.0 {
        return Ok(None);
    }
    let center_x = finite_json_number(param("centerX"), 0.0, element.id)?;
    let center_y = finite_json_number(param("centerY"), 0.0, element.id)?;
    let width = finite_json_number(param("width"), 0.0, element.id)?;
    let height = finite_json_number(param("height"), 0.0, element.id)?;
    let scale =
        crate::mask_domain::mask_scale(Some(finite_json_number(param("scale"), 1.0, element.id)?));
    Ok(Some(json!({
        "kind": "mask-shape",
        "shape": mask_type,
        "x": quad.center_x + center_x * quad.width,
        "y": quad.center_y + center_y * quad.height,
        "width": crate::mask_domain::mask_extent(width, scale) * quad.width,
        "height": crate::mask_domain::mask_extent(height, scale) * quad.height,
    })))
}

fn scene_state_quad_value(quad: SceneQuad) -> Value {
    json!({
        "centerX": quad.center_x,
        "centerY": quad.center_y,
        "width": quad.width,
        "height": quad.height,
        "rotationDegrees": quad.rotation_degrees,
        "flipX": quad.flip_x,
        "flipY": quad.flip_y,
    })
}

fn scene_state_video_entry(
    track_id: &str,
    element: RawSceneElement<'_>,
    time: MediaTime,
    time_offset: MediaTime,
    duration: MediaTime,
    transition_shift: MediaTime,
    paint_index: usize,
    canvas_width: f64,
    canvas_height: f64,
    position_scale: f64,
    media_source_dims: Option<&HashMap<String, (f64, f64)>>,
    source_rotations: Option<&HashMap<String, f64>>,
    element_source_dims: Option<&HashMap<String, HashMap<String, (f64, f64)>>>,
) -> Result<Value, String> {
    let local_time = scene_state_local_time(element, time);
    let end_time = scene_state_end(time_offset, duration, element.id)?;
    let sampled = sample_element_params(element, local_time)?;
    let sampled = sampled
        .as_object()
        .ok_or_else(|| scene_state_error(element.id, "sampled params must be an object"))?;
    let quad = scene_state_quad(
        element,
        track_id,
        sampled,
        canvas_width,
        canvas_height,
        position_scale,
        media_source_dims,
        source_rotations,
        element_source_dims,
    )?;
    let mask_recipe = scene_state_mask_recipe(element, sampled, quad)?;
    let mut entry = json!({
        "trackId": track_id,
        "elementId": element.id,
        "type": element.kind,
        "paintIndex": paint_index,
        "active": time >= time_offset && time < end_time,
        "localTime": local_time,
        "sourceTime": scene_state_source_time(element, local_time)?,
        "timeOffset": time_offset,
        "duration": duration,
        "transitionShift": transition_shift,
        "quad": scene_state_quad_value(quad),
    });
    let entry_object = entry
        .as_object_mut()
        .expect("scene state entry is an object");
    if let Some(recipe) = mask_recipe {
        entry_object.insert("maskRecipe".to_string(), recipe);
    }
    let entry_object = entry
        .as_object_mut()
        .expect("scene state entry is an object");
    for key in ["params", "effectParams", "maskParams"] {
        if let Some(value) = sampled.get(key) {
            entry_object.insert(key.to_string(), value.clone());
        }
    }
    Ok(entry)
}

fn scene_state_audio_entry(
    track_id: &str,
    element: RawSceneElement<'_>,
    time: MediaTime,
    muted: bool,
) -> Result<Value, String> {
    let local_time = scene_state_local_time(element, time);
    let sampled = sample_element_params(element, local_time)?;
    let params = sampled.get("params").cloned().unwrap_or_else(|| json!({}));
    let volume_db = finite_json_number(params.get("volume"), 0.0, element.id)?.clamp(-60.0, 20.0);
    let gain = if muted {
        0.0
    } else {
        10.0_f64.powf(volume_db / 20.0)
    };
    Ok(json!({
        "trackId": track_id,
        "elementId": element.id,
        "type": element.kind,
        "localTime": local_time,
        "sourceTime": scene_state_source_time(element, local_time)?,
        "params": params,
        "gain": gain,
    }))
}

fn resolve_scene_state_video_track(
    track: &RawSceneTrack<'_>,
    time: MediaTime,
    video: &mut Vec<Value>,
    canvas_width: f64,
    canvas_height: f64,
    position_scale: f64,
    media_source_dims: Option<&HashMap<String, (f64, f64)>>,
    source_rotations: Option<&HashMap<String, f64>>,
    element_source_dims: Option<&HashMap<String, HashMap<String, (f64, f64)>>>,
) -> Result<(), String> {
    if track.hidden {
        return Ok(());
    }
    let mut incoming_shifts = HashMap::with_capacity(track.transitions.len());
    for transition in &track.transitions {
        // This intentionally follows `Map#set`: a later enabled transition
        // targeting the same incoming element owns its shifted render window.
        incoming_shifts.insert(transition.element_b_id, transition.duration);
    }
    let elements_by_id = track
        .elements
        .iter()
        .filter(|element| matches!(element.kind, "video" | "image" | "template-clip"))
        .map(|element| (element.id, *element))
        .collect::<HashMap<_, _>>();
    let mut output_index = HashMap::with_capacity(track.elements.len());
    let mut elements = track.elements.clone();
    elements.sort_by(|left, right| {
        left.start_time
            .cmp(&right.start_time)
            .then_with(|| left.id.cmp(right.id))
    });
    for element in elements {
        if scene_state_bool(
            scene_state_object(element.value, element.id)?,
            "hidden",
            element.id,
            false,
        )? {
            continue;
        }
        let transition_shift = if matches!(element.kind, "video" | "image" | "template-clip") {
            incoming_shifts.get(element.id).copied().unwrap_or(0)
        } else {
            0
        };
        let time_offset = scene_state_computed_tick(
            element
                .start_time
                .checked_sub(transition_shift)
                .ok_or_else(|| scene_state_error(element.id, "transition shift overflows"))?,
            element.id,
            "transition timeOffset",
        )?;
        let duration = scene_state_computed_tick(
            element
                .duration
                .checked_add(transition_shift)
                .ok_or_else(|| scene_state_error(element.id, "transition duration overflows"))?,
            element.id,
            "transition duration",
        )?;
        let paint_index = video.len();
        output_index.insert(element.id, paint_index);
        video.push(scene_state_video_entry(
            track.id,
            element,
            time,
            time_offset,
            duration,
            transition_shift,
            paint_index,
            canvas_width,
            canvas_height,
            position_scale,
            media_source_dims,
            source_rotations,
            element_source_dims,
        )?);
    }
    for transition in &track.transitions {
        let (Some(element_a), Some(_element_b)) = (
            elements_by_id.get(transition.element_a_id),
            elements_by_id.get(transition.element_b_id),
        ) else {
            continue;
        };
        let end_time = scene_state_end(element_a.start_time, element_a.duration, element_a.id)?;
        let start_time = scene_state_computed_tick(
            end_time
                .checked_sub(transition.duration)
                .ok_or_else(|| scene_state_error(transition.id, "transition window overflows"))?,
            transition.id,
            "transition startTime",
        )?;
        if time < start_time || time > end_time {
            continue;
        }
        let (Some(element_a_index), Some(element_b_index)) = (
            output_index.get(transition.element_a_id).copied(),
            output_index.get(transition.element_b_id).copied(),
        ) else {
            continue;
        };
        let transition_value =
            scene_state_transition_value(transition, start_time, end_time, time)?;
        for (element_id, index) in [
            (transition.element_a_id, element_a_index),
            (transition.element_b_id, element_b_index),
        ] {
            let item = video
                .get_mut(index)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| scene_state_error(element_id, "video output is not an object"))?;
            if item.contains_key("transition") {
                return Err(scene_state_error(
                    element_id,
                    "participates in multiple active transitions",
                ));
            }
            item.insert("transition".to_string(), transition_value.clone());
        }
    }
    Ok(())
}

fn resolve_scene_state_audio_track(
    track: &RawSceneTrack<'_>,
    time: MediaTime,
    audio: &mut Vec<Value>,
) -> Result<(), String> {
    for element in &track.elements {
        let end_time = scene_state_end(element.start_time, element.duration, element.id)?;
        if time >= element.start_time && time < end_time {
            audio.push(scene_state_audio_entry(
                track.id,
                *element,
                time,
                track.muted,
            )?);
        }
    }
    Ok(())
}

/// Resolve a raw scene payload at a strict media tick.
///
/// Video is returned in paint order (main, then overlays from bottom to top)
/// for every visible element, including elements outside their render window.
/// `active` records the downstream `resolve.ts` window predicate. Audio mirrors
/// [`resolve_audio`]: active audio-track elements first, followed by enabled
/// source audio from main-track videos. Incoming video-transition preroll uses
/// the exact shifted window constructed by `scene-builder.ts`. `localTime`
/// stays in the original element coordinate system (`getElementLocalTime`),
/// while `timeOffset`, `duration`, and `transitionShift` expose the shifted
/// render window. `sourceTime` is absolute source ticks
/// (`trimStart + clip_to_source(localTime, trimStart, 1)`).
pub fn resolve_scene_state(payload: &Value, time: MediaTime) -> Result<Value, String> {
    resolve_scene_state_with_geometry(payload, time, 1920.0, 1080.0, 1.0, None, None)
}

/// Resolve scene state and compute compositor geometry in the timeline owner.
/// `media_source_dims` and `source_rotations` are keyed by each element's
/// `mediaId`; missing dimensions fall back to the canvas dimensions.
pub fn resolve_scene_state_with_geometry(
    payload: &Value,
    time: MediaTime,
    canvas_width: f64,
    canvas_height: f64,
    position_scale: f64,
    media_source_dims: Option<&HashMap<String, (f64, f64)>>,
    source_rotations: Option<&HashMap<String, f64>>,
) -> Result<Value, String> {
    resolve_scene_state_with_geometry_and_sources(
        payload,
        time,
        canvas_width,
        canvas_height,
        position_scale,
        media_source_dims,
        source_rotations,
        None,
    )
}

/// [`resolve_scene_state_with_geometry`] with per-element source-dimension
/// overrides keyed by `(trackId, elementId)`.
///
/// Host contributions own two inputs the authored payload cannot express: the
/// rasterized intrinsic size of a gauge/sticker and the `width x height`
/// canvas produced by non-capture pre-transform passes. Overriding the source
/// dimensions keeps contain-fit, rotation, position and authored scale in one
/// place while masks derive from the same quad.
pub fn resolve_scene_state_with_geometry_and_sources(
    payload: &Value,
    time: MediaTime,
    canvas_width: f64,
    canvas_height: f64,
    position_scale: f64,
    media_source_dims: Option<&HashMap<String, (f64, f64)>>,
    source_rotations: Option<&HashMap<String, f64>>,
    element_source_dims: Option<&HashMap<String, HashMap<String, (f64, f64)>>>,
) -> Result<Value, String> {
    if !canvas_width.is_finite()
        || !canvas_height.is_finite()
        || canvas_width <= 0.0
        || canvas_height <= 0.0
    {
        return Err(scene_state_error(
            "canvas",
            "width and height must be positive numbers",
        ));
    }
    if !position_scale.is_finite() {
        return Err(scene_state_error(
            "canvas.positionScale",
            "must be a finite number",
        ));
    }
    if time.unsigned_abs() > MAX_SAFE_TICK as u64 {
        return Err(scene_state_error("time", "must be a safe integer tick"));
    }
    let scene = payload.get("scenePayload").unwrap_or(payload);
    let scene = scene_state_object(scene, "scenePayload")?;
    let tracks = scene
        .get("tracks")
        .ok_or_else(|| scene_state_error("scene", "tracks is required"))?;
    let tracks = scene_state_object(tracks, "tracks")?;
    let main = tracks
        .get("main")
        .ok_or_else(|| scene_state_error("tracks.main", "is required"))?;
    let main = scene_state_track(main, Some("video"), 0, "main")?;
    let overlay = match tracks.get("overlay") {
        None => &[][..],
        Some(Value::Array(value)) => value.as_slice(),
        Some(_) => return Err(scene_state_error("tracks.overlay", "must be an array")),
    };
    let audio_tracks = match tracks.get("audio") {
        None => &[][..],
        Some(Value::Array(value)) => value.as_slice(),
        Some(_) => return Err(scene_state_error("tracks.audio", "must be an array")),
    };
    let overlay = overlay
        .iter()
        .enumerate()
        .map(|(index, track)| scene_state_track(track, None, index, "overlay"))
        .collect::<Result<Vec<_>, _>>()?;
    if overlay.iter().any(|track| track.kind == "audio") {
        return Err(scene_state_error(
            "tracks.overlay",
            "must not contain audio tracks",
        ));
    }
    let audio_tracks = audio_tracks
        .iter()
        .enumerate()
        .map(|(index, track)| scene_state_track(track, Some("audio"), index, "audio"))
        .collect::<Result<Vec<_>, _>>()?;

    let mut video = Vec::new();
    resolve_scene_state_video_track(
        &main,
        time,
        &mut video,
        canvas_width,
        canvas_height,
        position_scale,
        media_source_dims,
        source_rotations,
        element_source_dims,
    )?;
    for track in overlay.iter().rev() {
        resolve_scene_state_video_track(
            track,
            time,
            &mut video,
            canvas_width,
            canvas_height,
            position_scale,
            media_source_dims,
            source_rotations,
            element_source_dims,
        )?;
    }

    let mut audio = Vec::new();
    for track in &audio_tracks {
        resolve_scene_state_audio_track(track, time, &mut audio)?;
    }
    for element in &main.elements {
        if element.kind != "video"
            || scene_state_bool(
                scene_state_object(element.value, element.id)?,
                "hidden",
                element.id,
                false,
            )?
        {
            continue;
        }
        let element_object = scene_state_object(element.value, element.id)?;
        if !scene_state_bool(element_object, "isSourceAudioEnabled", element.id, true)? {
            continue;
        }
        let end_time = scene_state_end(element.start_time, element.duration, element.id)?;
        if time >= element.start_time && time < end_time {
            audio.push(scene_state_audio_entry(
                main.id, *element, time, main.muted,
            )?);
        }
    }

    Ok(json!({ "video": video, "audio": audio }))
}

/// Scene duration in ticks: max element end across every track.
pub fn scene_duration(scene: &TScene) -> MediaTime {
    let mut end: MediaTime = 0;
    for track in scene.all_tracks() {
        for element in track.elements() {
            let e = element
                .base()
                .start_time
                .saturating_add(element.base().duration);
            if e > end {
                end = e;
            }
        }
    }
    end
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use std::collections::HashMap;

    use super::{resolve_scene_state, resolve_scene_state_with_geometry};
    fn scene(main_elements: Vec<Value>) -> Value {
        json!({
            "tracks": {
                "main": {"id": "main", "type": "video", "elements": main_elements},
                "overlay": [],
                "audio": [],
            }
        })
    }

    fn video(id: &str, start_time: i64, duration: i64) -> Value {
        json!({
            "id": id,
            "type": "video",
            "mediaId": format!("media-{id}"),
            "startTime": start_time,
            "duration": duration,
            "trimStart": 0,
            "trimEnd": duration,
            "params": {},
        })
    }

    fn audio(id: &str, start_time: i64, duration: i64) -> Value {
        json!({
            "id": id,
            "type": "audio",
            "sourceType": "upload",
            "mediaId": format!("media-{id}"),
            "startTime": start_time,
            "duration": duration,
            "trimStart": 0,
            "trimEnd": duration,
            "params": {},
        })
    }

    fn ids<'a>(state: &'a Value, group: &str) -> Vec<&'a str> {
        state[group]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["elementId"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn excludes_hidden_tracks_and_elements() {
        let mut payload = scene(vec![video("shown", 0, 100), video("hidden", 0, 100)]);
        payload["tracks"]["main"]["elements"][1]["hidden"] = json!(true);
        payload["tracks"]["overlay"] = json!([{
            "id": "hidden-overlay",
            "type": "text",
            "hidden": true,
            "elements": [{
                "id": "overlay", "type": "text", "startTime": 0, "duration": 100,
                "trimStart": 0, "trimEnd": 100, "params": {}
            }]
        }]);

        assert_eq!(
            ids(&resolve_scene_state(&payload, 50).unwrap(), "video"),
            vec!["shown"]
        );
    }

    #[test]
    fn paints_main_then_reversed_overlays_with_start_and_id_sorting() {
        let mut payload = scene(vec![video("b", 0, 100), video("a", 0, 100)]);
        payload["tracks"]["overlay"] = json!([
            {"id": "top", "type": "text", "elements": [{
                "id": "top", "type": "text", "startTime": 0, "duration": 100,
                "trimStart": 0, "trimEnd": 100, "params": {}
            }]},
            {"id": "bottom", "type": "graphic", "elements": [{
                "id": "bottom", "type": "graphic", "startTime": 0, "duration": 100,
                "trimStart": 20, "trimEnd": 100, "params": {}
            }]}
        ]);

        let state = resolve_scene_state(&payload, 50).unwrap();
        assert_eq!(ids(&state, "video"), vec!["a", "b", "bottom", "top"]);
        assert_eq!(state["video"][2]["type"], json!("graphic"));
        assert_eq!(state["video"][2]["sourceTime"], json!(50));
        assert_eq!(state["video"][3]["paintIndex"], json!(3));
    }

    #[test]
    fn shifts_incoming_transition_window_and_only_attaches_inside_it() {
        let mut payload = scene(vec![video("a", 0, 100), video("b", 100, 100)]);
        payload["tracks"]["main"]["transitions"] = json!([{
            "id": "cut", "type": "cross-dissolve", "duration": 20, "params": {},
            "enabled": true, "elementAId": "a", "elementBId": "b"
        }]);

        let inactive = resolve_scene_state(&payload, 70).unwrap();
        assert_eq!(ids(&inactive, "video"), vec!["a", "b"]);
        assert_eq!(inactive["video"][0]["active"], json!(true));
        assert_eq!(inactive["video"][1]["active"], json!(false));
        assert!(inactive["video"][0].get("transition").is_none());

        let active = resolve_scene_state(&payload, 90).unwrap();
        assert_eq!(ids(&active, "video"), vec!["a", "b"]);
        assert_eq!(active["video"][1]["localTime"], json!(0));
        assert_eq!(active["video"][1]["sourceTime"], json!(0));
        assert_eq!(active["video"][1]["timeOffset"], json!(80));
        assert_eq!(active["video"][1]["duration"], json!(120));
        assert_eq!(active["video"][1]["transitionShift"], json!(20));
        assert_eq!(active["video"][0]["transition"]["progress"], json!(0.5));
        assert_eq!(
            active["video"][1]["transition"],
            active["video"][0]["transition"]
        );

        let endpoint = resolve_scene_state(&payload, 200).unwrap();
        assert_eq!(ids(&endpoint, "video"), vec!["a", "b"]);
        assert_eq!(endpoint["video"][0]["active"], json!(false));
        assert_eq!(endpoint["video"][1]["active"], json!(false));
        assert!(endpoint["video"][0].get("transition").is_none());
    }

    #[test]
    fn maps_constant_and_curve_retime_to_absolute_source_ticks() {
        let mut constant = video("constant", 0, 100);
        constant["trimStart"] = json!(5);
        constant["retime"] = json!({"rate": 2});
        let mut curve = video("curve", 0, 100);
        curve["trimStart"] = json!(10);
        curve["retime"] = json!({
            "mode": "curve",
            "points": [
                {"id": "p0", "sourceTime": 10, "rate": 1, "segmentToNext": "step"},
                {"id": "p1", "sourceTime": 110, "rate": 2, "segmentToNext": "step"}
            ]
        });

        let state = resolve_scene_state(&scene(vec![constant, curve]), 15).unwrap();
        assert_eq!(state["video"][0]["sourceTime"], json!(35));
        assert_eq!(state["video"][1]["sourceTime"], json!(25));
    }

    #[test]
    fn resolves_audio_tracks_and_default_enabled_main_source_audio() {
        let source_default = video("source-default", 0, 100);
        let mut source_disabled = video("source-disabled", 0, 100);
        source_disabled["isSourceAudioEnabled"] = json!(false);
        let mut payload = scene(vec![source_default, source_disabled]);
        payload["tracks"]["audio"] = json!([{
            "id": "audio-track", "type": "audio", "elements": [audio("audio", 0, 100)]
        }]);

        assert_eq!(
            ids(&resolve_scene_state(&payload, 50).unwrap(), "audio"),
            vec!["audio", "source-default"]
        );
    }

    #[test]
    fn samples_enriched_graphic_and_text_default_animation_channels() {
        let color_channel = json!({
            "r": {"keys": [
                {"time": 0, "value": 0.0, "segmentToNext": "linear"},
                {"time": 100, "value": 1.0, "segmentToNext": "linear"}
            ]},
            "g": {"keys": [
                {"time": 0, "value": 0.0, "segmentToNext": "linear"},
                {"time": 100, "value": 1.0, "segmentToNext": "linear"}
            ]},
            "b": {"keys": [
                {"time": 0, "value": 0.0, "segmentToNext": "linear"},
                {"time": 100, "value": 1.0, "segmentToNext": "linear"}
            ]},
            "a": {"keys": [
                {"time": 0, "value": 1.0, "segmentToNext": "linear"},
                {"time": 100, "value": 1.0, "segmentToNext": "linear"}
            ]}
        });
        let mut payload = scene(vec![]);
        payload["tracks"]["overlay"] = json!([
            {"id": "graphic-track", "type": "graphic", "elements": [{
                "id": "graphic", "type": "graphic", "definitionId": "rectangle",
                "startTime": 0, "duration": 100, "trimStart": 0, "trimEnd": 100,
                "params": {"fill": "#ffffff"},
                "animations": {"params.fill": color_channel}
            }]},
            {"id": "text-track", "type": "text", "elements": [{
                "id": "text", "type": "text", "startTime": 0, "duration": 100,
                "trimStart": 0, "trimEnd": 100,
                "params": {"color": "#ffffff", "background.color": "#000000"},
                "animations": {
                    "color": color_channel,
                    "background.color": color_channel
                }
            }]}
        ]);

        let state = resolve_scene_state(&payload, 50).unwrap();
        let elements = state["video"].as_array().unwrap();
        let graphic = elements
            .iter()
            .find(|entry| entry["elementId"] == "graphic")
            .unwrap();
        let text = elements
            .iter()
            .find(|entry| entry["elementId"] == "text")
            .unwrap();
        assert_eq!(graphic["params"]["fill"], json!("#bcbcbc"));
        assert_eq!(text["params"]["color"], json!("#bcbcbc"));
        assert_eq!(text["params"]["background.color"], json!("#bcbcbc"));
    }

    #[test]
    fn computes_contain_fit_scale_and_negative_scale_flips() {
        let mut item = video("quad", 0, 100);
        item["params"] = json!({
            "transform.scaleX": -2.0,
            "transform.scaleY": 0.5,
            "transform.rotate": 12.0,
        });
        let media_dims = HashMap::from([(String::from("media-quad"), (1920.0, 1080.0))]);
        let state = resolve_scene_state_with_geometry(
            &scene(vec![item]),
            0,
            1000.0,
            1000.0,
            1.0,
            Some(&media_dims),
            None,
        )
        .unwrap();
        let quad = &state["video"][0]["quad"];
        assert!((quad["centerX"].as_f64().unwrap() - 500.0).abs() < 1e-9);
        assert!((quad["centerY"].as_f64().unwrap() - 500.0).abs() < 1e-9);
        assert!((quad["width"].as_f64().unwrap() - 2000.0).abs() < 1e-9);
        assert!((quad["height"].as_f64().unwrap() - 281.25).abs() < 1e-9);
        assert_eq!(quad["rotationDegrees"], json!(12.0));
        assert_eq!(quad["flipX"], json!(true));
        assert_eq!(quad["flipY"], json!(false));
    }

    #[test]
    fn contain_fits_source_rotated_bounds_without_swapping_coded_quad_dimensions() {
        let media_dims = HashMap::from([(String::from("media-rotated"), (1920.0, 1080.0))]);
        for (canvas_width, canvas_height, expected_width, expected_height) in [
            (1280.0, 720.0, 720.0, 405.0),
            (720.0, 1280.0, 1280.0, 720.0),
        ] {
            for rotation in [90.0, 270.0] {
                let source_rotations = HashMap::from([(String::from("media-rotated"), rotation)]);
                let state = resolve_scene_state_with_geometry(
                    &scene(vec![video("rotated", 0, 100)]),
                    0,
                    canvas_width,
                    canvas_height,
                    1.0,
                    Some(&media_dims),
                    Some(&source_rotations),
                )
                .unwrap();
                let quad = &state["video"][0]["quad"];
                let width = quad["width"].as_f64().unwrap();
                let height = quad["height"].as_f64().unwrap();
                assert!(
                    (width - expected_width).abs() < 1e-9,
                    "rotation {rotation}, canvas {canvas_width}x{canvas_height}: width {width}"
                );
                assert!((height - expected_height).abs() < 1e-9);
                // The renderer rotates the coded quad once: displayed bounds
                // swap axes, fit inside the canvas, and touch one canvas edge.
                assert!(height <= canvas_width && width <= canvas_height);
                assert!(
                    (height - canvas_width).abs() < 1e-9 || (width - canvas_height).abs() < 1e-9
                );
                assert_eq!(quad["rotationDegrees"], json!(rotation));
                assert_eq!(quad["flipX"], json!(false));
                assert_eq!(quad["flipY"], json!(false));
            }
        }
    }

    #[test]
    fn accumulates_source_rotation_and_scales_position_offset() {
        let mut item = video("rotated", 0, 100);
        item["params"] = json!({
            "transform.positionX": 3.0,
            "transform.positionY": -4.0,
            "transform.rotate": 10.0,
        });
        let source_rotations = HashMap::from([(String::from("media-rotated"), 90.0)]);
        let state = resolve_scene_state_with_geometry(
            &scene(vec![item]),
            0,
            100.0,
            80.0,
            2.0,
            None,
            Some(&source_rotations),
        )
        .unwrap();
        assert_eq!(state["video"][0]["quad"]["centerX"], json!(56.0));
        assert_eq!(state["video"][0]["quad"]["centerY"], json!(32.0));
        assert_eq!(state["video"][0]["quad"]["rotationDegrees"], json!(100.0));
    }

    #[test]
    fn falls_back_to_canvas_dimensions_when_media_dimensions_are_missing() {
        let state = resolve_scene_state_with_geometry(
            &scene(vec![video("fallback", 0, 100)]),
            0,
            100.0,
            80.0,
            1.0,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            state["video"][0]["quad"],
            json!({
                "centerX": 50.0,
                "centerY": 40.0,
                "width": 100.0,
                "height": 80.0,
                "rotationDegrees": 0.0,
                "flipX": false,
                "flipY": false,
            })
        );
    }

    #[test]
    fn emits_simple_first_mask_recipe_and_omits_unsupported_masks() {
        let mut rectangle = video("rectangle-mask", 0, 100);
        rectangle["params"] = json!({
            "transform.scaleX": 2.0,
            "transform.positionX": 1.0,
        });
        rectangle["masks"] = json!([{
            "id": "mask",
            "type": "rectangle",
            "params": {
                "centerX": 0.25,
                "centerY": -0.5,
                "width": 0.5,
                "height": 0.25,
                "scale": 0.5,
                "feather": 0,
                "strokeWidth": 0,
                "rotation": 0
            }
        }]);
        let mut ellipse = video("ellipse-mask", 0, 100);
        ellipse["masks"] = json!([{
            "id": "mask",
            "type": "ellipse",
            "params": {
                "width": 0.5,
                "height": 0.5,
                "feather": 1,
                "strokeWidth": 0,
                "rotation": 0
            }
        }]);
        let mut rotated = video("rotated-mask", 0, 100);
        rotated["masks"] = json!([{
            "id": "mask",
            "type": "rectangle",
            "params": {
                "width": 0.5,
                "height": 0.5,
                "feather": 0,
                "strokeWidth": 0,
                "rotation": 15
            }
        }]);
        let state = resolve_scene_state_with_geometry(
            &scene(vec![rectangle, ellipse, rotated]),
            0,
            100.0,
            80.0,
            1.0,
            None,
            None,
        )
        .unwrap();
        let rectangle_entry = state["video"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["elementId"] == "rectangle-mask")
            .unwrap();
        assert_eq!(
            rectangle_entry["maskRecipe"],
            json!({
                "kind": "mask-shape",
                "shape": "rectangle",
                "x": 101.0,
                "y": 0.0,
                "width": 50.0,
                "height": 10.0,
            })
        );
        for id in ["ellipse-mask", "rotated-mask"] {
            let entry = state["video"]
                .as_array()
                .unwrap()
                .iter()
                .find(|entry| entry["elementId"] == id)
                .unwrap();
            assert!(entry.get("maskRecipe").is_none());
        }
    }

    #[test]
    fn scene_frame_samples_freeform_point_channels_and_box_control_extents() {
        let mut freeform = video("freeform", 0, 100);
        freeform["masks"] = json!([{"id":"path","type":"freeform","params":{"path":[{"id":"p","x":-0.4,"y":0.1,"inX":0,"inY":0,"outX":0,"outY":0}],"closed":true}}]);
        freeform["animations"] = json!({"masks.path.params.path.p.x":{"keys":[
            {"id":"a","time":0,"value":-0.4,"segmentToNext":"linear","tangentMode":"flat"},
            {"id":"b","time":100,"value":0.4,"segmentToNext":"linear","tangentMode":"flat"}
        ]}});
        let mut rectangle = video("rectangle", 0, 100);
        rectangle["masks"] = json!([{"id":"box","type":"rectangle","params":{"centerX":0.0,"centerY":0.0,"width":0.5,"height":0.5,"scale":1.0,"rotation":0.0,"feather":0.0,"strokeWidth":0.0}}]);
        rectangle["animations"] = json!({"masks.box.params.width":{"keys":[{"id":"w0","time":0,"value":0.5,"segmentToNext":"linear","tangentMode":"flat"},{"id":"w1","time":100,"value":1.0,"segmentToNext":"linear","tangentMode":"flat"}]}});
        let state = resolve_scene_state_with_geometry(
            &scene(vec![freeform, rectangle]),
            50,
            100.0,
            100.0,
            1.0,
            None,
            None,
        )
        .unwrap();
        let entries = state["video"].as_array().unwrap();
        let path = entries
            .iter()
            .find(|entry| entry["elementId"] == "freeform")
            .unwrap();
        assert_eq!(path["maskParams"]["path"]["path"][0]["x"], json!(0.0));
        let box_entry = entries
            .iter()
            .find(|entry| entry["elementId"] == "rectangle")
            .unwrap();
        assert_eq!(box_entry["maskParams"]["box"]["width"], json!(0.75));
    }

    #[test]
    fn mask_recipe_clamps_extent_and_ignores_nonpositive_scale() {
        let mut clamped = video("clamped", 0, 100);
        clamped["masks"] = json!([{
            "id": "mask",
            "type": "rectangle",
            "params": {
                "width": 0.001, "height": 0.001, "scale": 0.1,
                "feather": 0, "strokeWidth": 0, "rotation": 0
            }
        }]);
        let mut fallback = video("fallback", 0, 100);
        fallback["masks"] = json!([{
            "id": "mask",
            "type": "ellipse",
            "params": {
                "width": 0.5, "height": 0.5, "scale": -2,
                "feather": 0, "strokeWidth": 0, "rotation": 0
            }
        }]);
        let state = resolve_scene_state_with_geometry(
            &scene(vec![clamped, fallback]),
            0,
            100.0,
            80.0,
            1.0,
            None,
            None,
        )
        .unwrap();
        let recipe_for = |id: &str| {
            state["video"]
                .as_array()
                .unwrap()
                .iter()
                .find(|entry| entry["elementId"] == id)
                .unwrap()["maskRecipe"]
                .clone()
        };
        // MIN_MASK_DIMENSION (0.01) normalized against the 100x80 quad.
        assert_eq!(recipe_for("clamped")["width"], json!(1.0));
        assert_eq!(recipe_for("clamped")["height"], json!(0.8));
        assert_eq!(recipe_for("fallback")["width"], json!(50.0));
        assert_eq!(recipe_for("fallback")["height"], json!(40.0));
    }

    #[test]
    fn audio_entries_include_sampled_volume_and_parameters() {
        let mut clip = audio("gain", 0, 100);
        clip["params"] = json!({"volume": -6.0, "custom": 2.0});
        clip["animations"] = json!({
            "volume": {
                "keys": [
                    {"time": 0, "value": -6.0, "segmentToNext": "linear"},
                    {"time": 50, "value": -12.0, "segmentToNext": "linear"}
                ]
            }
        });
        let mut document = scene(vec![]);
        document["tracks"]["audio"] = json!([{
            "id": "audio-track", "type": "audio", "elements": [clip]
        }]);

        let state = resolve_scene_state(&document, 75).unwrap();
        assert_eq!(state["audio"][0]["params"]["volume"], json!(-12.0));
        assert!(
            (state["audio"][0]["gain"].as_f64().unwrap() - 10f64.powf(-12.0 / 20.0)).abs() < 1e-12
        );
        assert_eq!(state["audio"][0]["params"]["custom"], json!(2.0));
        assert_eq!(state["audio"][0]["sourceTime"], json!(75));
        document["tracks"]["audio"][0]["muted"] = json!(true);
        let muted = resolve_scene_state(&document, 75).unwrap();
        assert_eq!(muted["audio"][0]["gain"], json!(0.0));
    }

    #[test]
    fn rejects_malformed_payloads_and_unsafe_ticks() {
        let missing_main = json!({"tracks": {"overlay": [], "audio": []}});
        assert!(resolve_scene_state(&missing_main, 0)
            .unwrap_err()
            .contains("tracks.main"));

        let malformed_element = scene(vec![json!({
            "id": "bad", "type": "video", "startTime": 0, "duration": 100,
            "trimStart": 0, "params": {}
        })]);
        assert!(resolve_scene_state(&malformed_element, 0)
            .unwrap_err()
            .contains("trimEnd"));

        let unsafe_tick = scene(vec![video("unsafe", 9_007_199_254_740_992, 1)]);
        assert!(resolve_scene_state(&unsafe_tick, 0)
            .unwrap_err()
            .contains("safe integer tick"));
    }
}
