//! Lossless, source-guarded clip-effect intent. Hosts supply complete effect bodies;
//! registry defaults, UUID allocation, evaluation, and preview overlays remain host-owned.
//!
//! Effect edits deliberately retain animation channels, including channels referring
//! to removed effects. Effect-keyframe channel governance belongs to the animation stage.
use crate::edit_exec::{EditExecOutcome, EditRejection};
use serde_json::{Map, Value};

const MAX_SAFE_INDEX: u64 = 9_007_199_254_740_991;

/// Validate the strict effect-intent wire shape without decoding or changing a scene.
/// The headless typed protocol uses this same validator as raw executor dispatch.
pub fn validate_payload(payload: &Value) -> Result<(), &'static str> {
    parse(payload).map(|_| ())
}

struct Intent<'a> {
    element_id: &'a str,
    source_track_id: &'a str,
    action: Action<'a>,
}

enum Action<'a> {
    Add(&'a Value),
    Remove(&'a str),
    Params(&'a str, &'a Map<String, Value>),
    SetEnabled(&'a str, bool),
    Reorder(u64, u64),
    ReplaceList(&'a Vec<Value>),
}

fn parse(payload: &Value) -> Result<Intent<'_>, &'static str> {
    let object = payload.as_object().ok_or("payload must be an object")?;
    if payload["payloadVersion"].as_i64() != Some(1) {
        return Err("payloadVersion must be 1");
    }
    let element_id = nonempty(&payload["elementId"]).ok_or("elementId must be nonempty")?;
    let source_track_id =
        nonempty(&payload["sourceTrackId"]).ok_or("sourceTrackId must be nonempty")?;
    let action_name = payload["action"].as_str().ok_or("action required")?;
    for key in object.keys() {
        let allowed = matches!(
            key.as_str(),
            "payloadVersion" | "elementId" | "sourceTrackId" | "action"
        ) || match action_name {
            "add" => key == "effect",
            "remove" => key == "effectId",
            "params" => key == "effectId" || key == "params",
            "set-enabled" => key == "effectId" || key == "enabled",
            "reorder" => key == "fromIndex" || key == "toIndex",
            "replace-list" => key == "effects",
            _ => false,
        };
        if !allowed {
            return Err("unknown or forbidden action field");
        }
    }
    let effect_id = || nonempty(&payload["effectId"]).ok_or("effectId must be nonempty");
    let action = match action_name {
        "add" => {
            validate_effect(&payload["effect"], true)?;
            Action::Add(&payload["effect"])
        }
        "remove" => Action::Remove(effect_id()?),
        "params" => {
            let params = payload["params"]
                .as_object()
                .ok_or("params must be an object")?;
            validate_params(params)?;
            portable(&payload["params"])?;
            Action::Params(effect_id()?, params)
        }
        "set-enabled" => Action::SetEnabled(
            effect_id()?,
            payload["enabled"]
                .as_bool()
                .ok_or("enabled must be boolean")?,
        ),
        "reorder" => Action::Reorder(index(&payload["fromIndex"])?, index(&payload["toIndex"])?),
        "replace-list" => {
            let effects = payload["effects"]
                .as_array()
                .ok_or("effects must be an array")?;
            for effect in effects {
                validate_effect(effect, true)?;
            }
            Action::ReplaceList(effects)
        }
        _ => return Err("unknown effect action"),
    };
    Ok(Intent {
        element_id,
        source_track_id,
        action,
    })
}

fn index(value: &Value) -> Result<u64, &'static str> {
    value
        .as_u64()
        .filter(|index| *index <= MAX_SAFE_INDEX)
        .ok_or("effect indices must be safe nonnegative integers")
}
fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}
fn validate_params(params: &Map<String, Value>) -> Result<(), &'static str> {
    for value in params.values() {
        match value {
            Value::String(_) | Value::Bool(_) => {}
            Value::Number(number) if number.as_f64().is_some_and(f64::is_finite) => {}
            _ => return Err("effect params must contain finite numbers, strings, or booleans"),
        }
    }
    Ok(())
}
fn validate_effect(effect: &Value, incoming: bool) -> Result<(), &'static str> {
    let object = effect.as_object().ok_or("effect must be an object")?;
    nonempty(&effect["id"]).ok_or("effect id must be nonempty")?;
    nonempty(&effect["type"]).ok_or("effect type must be nonempty")?;
    match object.get("params") {
        Some(Value::Object(params)) if incoming => validate_params(params)?,
        Some(Value::Object(_)) => {}
        None if !incoming => {}
        _ => return Err("effect params must be an object"),
    }
    match object.get("enabled") {
        Some(Value::Bool(_)) => {}
        None if !incoming => {}
        _ => return Err("effect enabled must be boolean"),
    }
    if incoming {
        portable(effect)?;
    }
    Ok(())
}
fn portable(value: &Value) -> Result<(), &'static str> {
    crate::payload::assert_no_pixel_payload(value).map_err(|_| "pixel payload is not portable")?;
    fn runtime_fields(value: &Value) -> Result<(), &'static str> {
        match value {
            Value::Object(object) => {
                for (key, value) in object {
                    if ["buffer", "nativeHandle", "textureHandle"]
                        .iter()
                        .any(|name| key.eq_ignore_ascii_case(name))
                    {
                        return Err("runtime fields are not portable");
                    }
                    runtime_fields(value)?;
                }
            }
            Value::Array(values) => {
                for value in values {
                    runtime_fields(value)?;
                }
            }
            Value::Number(number) if !number.as_f64().is_some_and(f64::is_finite) => {
                return Err("numbers must be finite")
            }
            _ => {}
        }
        Ok(())
    }
    runtime_fields(value)
}

type TrackLocation = (&'static str, usize);
fn resolve_track<'a>(scene: &'a Value, id: &str) -> Option<(TrackLocation, &'a Value)> {
    let tracks = scene.get("tracks")?;
    tracks
        .get("main")
        .into_iter()
        .map(|track| (("main", 0), track))
        .chain(["overlay", "audio"].into_iter().flat_map(move |group| {
            tracks
                .get(group)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .enumerate()
                .map(move |(index, track)| ((group, index), track))
        }))
        .find(|(_, track)| track["id"].as_str() == Some(id))
}
fn elements_mut(scene: &mut Value, (group, index): TrackLocation) -> Option<&mut Vec<Value>> {
    let tracks = scene.get_mut("tracks")?;
    let track = if group == "main" {
        tracks.get_mut(group)?
    } else {
        tracks.get_mut(group)?.as_array_mut()?.get_mut(index)?
    };
    track.get_mut("elements")?.as_array_mut()
}
fn reject(reason: &str, detail: &str) -> EditExecOutcome {
    EditExecOutcome::Rejected(EditRejection {
        reason: reason.into(),
        detail: detail.into(),
    })
}

pub(crate) fn execute(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = nonempty(&command["sceneId"]) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let intent = match parse(&command["payload"]) {
        Ok(intent) => intent,
        Err(detail) => return reject("payload-invalid", detail),
    };
    let Some(entry) = document["scenes"].as_array().and_then(|entries| {
        entries
            .iter()
            .find(|entry| entry["sceneId"].as_str() == Some(scene_id))
    }) else {
        return reject("scene-not-found", "scene not found");
    };
    let payload = &entry["payload"];
    let scene = payload.get("scenePayload").unwrap_or(payload);
    let Some((location, track)) = resolve_track(scene, intent.source_track_id) else {
        return reject("element-not-found", "source track not found");
    };
    let Some(elements) = track["elements"].as_array() else {
        return reject("payload-invalid", "source track elements must be an array");
    };
    let mut found = false;
    // Validate every same-ID target before cloning the scene or applying any edit.
    for element in elements
        .iter()
        .filter(|element| element["id"].as_str() == Some(intent.element_id))
    {
        found = true;
        if !matches!(
            element["type"].as_str(),
            Some("video" | "image" | "text" | "sticker" | "gauge" | "graphic")
        ) {
            return reject("payload-invalid", "element does not support clip effects");
        }
        let effects = match element.get("effects") {
            None => &[][..],
            Some(Value::Array(effects)) => effects.as_slice(),
            _ => return reject("payload-invalid", "existing effects must be an array"),
        };
        for effect in effects {
            if let Err(detail) = validate_effect(effect, false) {
                return reject("payload-invalid", detail);
            }
        }
        match &intent.action {
            Action::Add(effect)
                if effects
                    .iter()
                    .any(|existing| existing["id"] == effect["id"]) =>
            {
                return reject("payload-invalid", "duplicate effect id")
            }
            Action::Remove(id) | Action::Params(id, _) | Action::SetEnabled(id, _)
                if !effects
                    .iter()
                    .any(|effect| effect["id"].as_str() == Some(*id)) =>
            {
                return reject("element-not-found", "effect not found")
            }
            Action::Reorder(from, _) if *from >= effects.len() as u64 => {
                return reject("payload-invalid", "effect source index out of range")
            }
            _ => {}
        }
    }
    if !found {
        return reject("element-not-found", "element not found on source track");
    }
    let mut draft = scene.clone();
    let Some(elements) = elements_mut(&mut draft, location) else {
        return reject("payload-invalid", "source track elements missing");
    };
    for element in elements
        .iter_mut()
        .filter(|element| element["id"].as_str() == Some(intent.element_id))
    {
        let Some(object) = element.as_object_mut() else {
            return reject("payload-invalid", "element must be an object");
        };
        if let Action::ReplaceList(effects) = &intent.action {
            object.insert("effects".into(), Value::Array((*effects).clone()));
            continue;
        }
        let Some(effects) = object
            .entry("effects")
            .or_insert_with(|| Value::Array(Vec::new()))
            .as_array_mut()
        else {
            return reject("payload-invalid", "existing effects must be an array");
        };
        match &intent.action {
            Action::Add(effect) => effects.push((*effect).clone()),
            Action::Remove(id) => effects.retain(|effect| effect["id"].as_str() != Some(*id)),
            Action::Params(id, patch) => {
                for effect in effects
                    .iter_mut()
                    .filter(|effect| effect["id"].as_str() == Some(*id))
                {
                    let Some(object) = effect.as_object_mut() else {
                        return reject("payload-invalid", "effect must be an object");
                    };
                    let Some(params) = object
                        .entry("params")
                        .or_insert_with(|| Value::Object(Map::new()))
                        .as_object_mut()
                    else {
                        return reject("payload-invalid", "effect params must be an object");
                    };
                    for (key, value) in patch.iter() {
                        params.insert(key.clone(), value.clone());
                    }
                }
            }
            Action::SetEnabled(id, enabled) => {
                for effect in effects
                    .iter_mut()
                    .filter(|effect| effect["id"].as_str() == Some(*id))
                {
                    let Some(object) = effect.as_object_mut() else {
                        return reject("payload-invalid", "effect must be an object");
                    };
                    object.insert("enabled".into(), Value::Bool(*enabled));
                }
            }
            Action::Reorder(from, to) => {
                let Ok(from) = usize::try_from(*from) else {
                    return reject("payload-invalid", "effect source index out of range");
                };
                if from >= effects.len() {
                    return reject("payload-invalid", "effect source index out of range");
                }
                let effect = effects.remove(from);
                let Ok(to) = usize::try_from((*to).min(effects.len() as u64)) else {
                    return reject("payload-invalid", "effect destination index out of range");
                };
                effects.insert(to, effect);
            }
            Action::ReplaceList(_) => {}
        }
    }
    EditExecOutcome::Applied {
        scene_id: scene_id.into(),
        scene_payload: draft,
    }
}
