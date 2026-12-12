//! Lossless track lifecycle/state rules for the opt-in core-owned command paths.
//!
//! Default placement uses display order: overlays, main video, then audio.
//! State writes validate all requested capabilities before changing any field;
//! unrecognized scene, track, and element data never crosses a typed codec.
use serde_json::{json, Value};

pub(crate) struct TrackState<'a> {
    track_id: &'a str,
    muted: Option<bool>,
    hidden: Option<bool>,
}

pub(crate) fn parse_track_state(payload: &Value) -> Result<TrackState<'_>, &'static str> {
    let object = payload
        .as_object()
        .ok_or("track state payload must be an object")?;
    if object.keys().any(|key| {
        !matches!(
            key.as_str(),
            "payloadVersion" | "trackId" | "muted" | "hidden"
        )
    }) {
        return Err("track state payload contains an unknown field");
    }
    if payload["payloadVersion"].as_u64() != Some(1) {
        return Err("payloadVersion must be exactly 1");
    }
    let track_id = payload["trackId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("trackId must be non-empty")?;
    let flag = |key| match object.get(key) {
        None => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err("track state flags must be boolean"),
    };
    let muted = flag("muted")?;
    let hidden = flag("hidden")?;
    if muted.is_none() && hidden.is_none() {
        return Err("track state requires muted or hidden");
    }
    Ok(TrackState {
        track_id,
        muted,
        hidden,
    })
}

/// Main video is a valid target; returns false only when the target is absent.
pub(crate) fn apply_track_state_raw(
    scene: &mut Value,
    state: &TrackState<'_>,
) -> Result<bool, &'static str> {
    let tracks = scene
        .get_mut("tracks")
        .and_then(Value::as_object_mut)
        .ok_or("scene has no tracks object")?;
    if let Some(track) = tracks.get_mut("main") {
        if update_track_state(track, state)? {
            return Ok(true);
        }
    }
    for group in ["overlay", "audio"] {
        if let Some(list) = tracks.get_mut(group).and_then(Value::as_array_mut) {
            for track in list {
                if update_track_state(track, state)? {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

fn update_track_state(track: &mut Value, state: &TrackState<'_>) -> Result<bool, &'static str> {
    if track["id"].as_str() != Some(state.track_id) {
        return Ok(false);
    }
    let track_type = track["type"].as_str().unwrap_or_default();
    if state.muted.is_some() && !matches!(track_type, "video" | "audio") {
        return Err("muted is unsupported for this track type");
    }
    if state.hidden.is_some() && !matches!(track_type, "video" | "text" | "graphic" | "effect") {
        return Err("hidden is unsupported for this track type");
    }
    if let Some(muted) = state.muted {
        track["muted"] = Value::Bool(muted);
    }
    if let Some(hidden) = state.hidden {
        track["hidden"] = Value::Bool(hidden);
    }
    Ok(true)
}

/// Create an empty track using core-owned names, flags, and placement. ID
/// uniqueness and the optional display index are checked by the dispatcher.
pub(crate) fn add_default_track_raw(
    scene: &mut Value,
    payload: &Value,
    track_id: &str,
    track_type: &str,
    display_index: Option<usize>,
) -> Result<(), &'static str> {
    if payload["payloadVersion"].as_u64() != Some(1) {
        return Err("payloadVersion must be exactly 1");
    }
    let default_name = match track_type {
        "video" => "Video track",
        "audio" => "Audio track",
        "text" => "Text track",
        "graphic" => "Graphic track",
        "effect" => "Effect track",
        _ => return Err("default placement requires a known track type"),
    };
    let name = match payload.get("name") {
        None => default_name,
        Some(Value::String(name)) => name.as_str(),
        Some(_) => return Err("name must be a string"),
    };
    let overlay_len = scene["tracks"]["overlay"].as_array().map_or(0, Vec::len);
    let tracks = scene
        .get_mut("tracks")
        .and_then(Value::as_object_mut)
        .ok_or("scene has no tracks object")?;
    let group = if track_type == "audio" {
        "audio"
    } else {
        "overlay"
    };
    let list = tracks
        .entry(group)
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or("track group is not an array")?;
    let index = match display_index {
        Some(index) if track_type == "audio" => index.saturating_sub(overlay_len).saturating_sub(1),
        Some(index) => index,
        None if track_type == "effect" => 0,
        None => list.len(),
    };
    let mut track = json!({"id":track_id,"type":track_type,"name":name,"elements":[]});
    if matches!(track_type, "video" | "audio") {
        track["muted"] = Value::Bool(false);
    }
    if track_type != "audio" {
        track["hidden"] = Value::Bool(false);
    }
    list.insert(index.min(list.len()), track);
    Ok(())
}
