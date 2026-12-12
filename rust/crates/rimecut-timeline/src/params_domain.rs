//! Lossless params updates for the opt-in source-guarded/replace command path.
use serde_json::{Map, Value};

pub(crate) fn apply_params_raw(
    scene: &mut Value,
    element_id: &str,
    patch: &Map<String, Value>,
    replace: bool,
    source_track_id: Option<&str>,
) -> Result<(), &'static str> {
    let tracks = scene
        .get_mut("tracks")
        .and_then(Value::as_object_mut)
        .ok_or("scene tracks missing")?;
    for group in tracks.values_mut() {
        if let Some(group_tracks) = group.as_array_mut() {
            for track in group_tracks {
                if update_track(track, element_id, patch, replace, source_track_id)? {
                    return Ok(());
                }
            }
        } else if group.is_object()
            && update_track(group, element_id, patch, replace, source_track_id)?
        {
            return Ok(());
        }
    }
    Err("element not found")
}

fn update_track(
    track: &mut Value,
    element_id: &str,
    patch: &Map<String, Value>,
    replace: bool,
    source_track_id: Option<&str>,
) -> Result<bool, &'static str> {
    let source_matches = source_track_id.is_none_or(|id| track["id"].as_str() == Some(id));
    if !source_matches {
        return Ok(false);
    }
    let Some(elements) = track.get_mut("elements").and_then(Value::as_array_mut) else {
        return Ok(false);
    };
    let mut updated = false;
    for element in elements
        .iter_mut()
        .filter(|element| element["id"].as_str() == Some(element_id))
    {
        let object = element.as_object_mut().ok_or("element must be an object")?;
        if replace {
            object.insert("params".into(), Value::Object(Map::new()));
        }
        let params = object
            .entry("params")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or("element params must be an object")?;
        for (key, value) in patch {
            if value.is_null() {
                params.remove(key);
            } else {
                params.insert(key.clone(), value.clone());
            }
        }
        updated = true;
    }
    Ok(updated)
}

pub(crate) fn validate_params(patch: &Map<String, Value>) -> Result<(), &'static str> {
    for value in patch.values() {
        match value {
            Value::Null | Value::String(_) | Value::Bool(_) => {}
            Value::Number(number) if number.as_f64().is_some_and(f64::is_finite) => {}
            _ => return Err("params values must be finite scalar or null"),
        }
    }
    Ok(())
}
