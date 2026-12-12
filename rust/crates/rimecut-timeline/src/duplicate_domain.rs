//! Lossless raw duplication of timeline elements.
//!
//! This intentionally operates only on JSON.  A duplicate must preserve fields
//! that the typed timeline schema does not know about, so it never crosses a
//! typed `TScene` or `TimelineElement` codec.
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawDuplicateError {
    pub reason: &'static str,
    pub detail: String,
}

impl RawDuplicateError {
    fn invalid(detail: impl Into<String>) -> Self {
        Self {
            reason: "payload-invalid",
            detail: detail.into(),
        }
    }
    fn missing(detail: impl Into<String>) -> Self {
        Self {
            reason: "element-not-found",
            detail: detail.into(),
        }
    }
}

#[derive(Debug)]
struct Request<'a> {
    source_track_id: &'a str,
    new_track_id: &'a str,
    elements: HashMap<&'a str, &'a str>,
}

#[derive(Debug)]
struct Plan<'scene, 'request> {
    group: &'static str,
    new_track_id: &'request str,
    track_type: &'scene str,
    elements: Vec<(&'scene Value, &'request str)>,
}

/// Apply `timeline.duplicate` to the scene selected by the wire-shaped command.
pub(crate) fn execute(
    document: &Value,
    command: &Value,
) -> Result<(String, Value), RawDuplicateError> {
    let scene_id = non_empty(command.get("sceneId").and_then(Value::as_str), "sceneId")?.to_owned();
    let payload = command
        .get("payload")
        .ok_or_else(|| RawDuplicateError::invalid("payload missing"))?;
    let requests = parse_payload(payload)?;
    let source = scene_payload(document, &scene_id).ok_or_else(|| RawDuplicateError {
        reason: "scene-not-found",
        detail: "duplicate scene missing".into(),
    })?;
    let plans = validate_and_plan(source, &requests)?;
    let mut draft = source.clone();
    for plan in plans {
        let mut clones = Vec::with_capacity(plan.elements.len());
        for (source_element, new_id) in plan.elements {
            clones.push(clone_element(source_element, new_id)?);
        }
        let track = default_track(plan.new_track_id, plan.track_type, clones)?;
        let list = draft
            .get_mut("tracks")
            .and_then(Value::as_object_mut)
            .and_then(|tracks| {
                tracks.get_mut(if plan.track_type == "audio" {
                    "audio"
                } else {
                    "overlay"
                })
            })
            .and_then(Value::as_array_mut)
            .ok_or_else(|| {
                RawDuplicateError::invalid(format!("{} tracks must be an array", plan.group))
            })?;
        // Repeated prepends deliberately put a later source track above an earlier one.
        list.insert(0, track);
    }
    Ok((scene_id, draft))
}

fn parse_payload(payload: &Value) -> Result<Vec<Request<'_>>, RawDuplicateError> {
    let object = payload
        .as_object()
        .ok_or_else(|| RawDuplicateError::invalid("duplicate payload must be an object"))?;
    if object.len() != 2 || !object.contains_key("payloadVersion") || !object.contains_key("tracks")
    {
        return Err(RawDuplicateError::invalid(
            "duplicate payload contains an unknown or missing field",
        ));
    }
    if payload["payloadVersion"].as_u64() != Some(1) {
        return Err(RawDuplicateError::invalid(
            "payloadVersion must be exactly 1",
        ));
    }
    let groups = payload["tracks"]
        .as_array()
        .ok_or_else(|| RawDuplicateError::invalid("tracks must be an array"))?;
    if groups.is_empty() || groups.len() > 1024 {
        return Err(RawDuplicateError::invalid(
            "tracks must contain 1..=1024 groups",
        ));
    }
    let mut source_ids = HashSet::new();
    let mut new_track_ids = HashSet::new();
    let mut new_element_ids = HashSet::new();
    let mut total = 0usize;
    let mut requests = Vec::with_capacity(groups.len());
    for group in groups {
        let object = group
            .as_object()
            .ok_or_else(|| RawDuplicateError::invalid("duplicate track group must be an object"))?;
        if object.len() != 3
            || !object.contains_key("sourceTrackId")
            || !object.contains_key("newTrackId")
            || !object.contains_key("elements")
        {
            return Err(RawDuplicateError::invalid(
                "duplicate track group contains an unknown or missing field",
            ));
        }
        let source_track_id = non_empty(group["sourceTrackId"].as_str(), "sourceTrackId")?;
        let new_track_id = non_empty(group["newTrackId"].as_str(), "newTrackId")?;
        if !source_ids.insert(source_track_id) {
            return Err(RawDuplicateError::invalid("sourceTrackId must be unique"));
        }
        if !new_track_ids.insert(new_track_id) {
            return Err(RawDuplicateError::invalid("newTrackId must be unique"));
        }
        let elements = group["elements"]
            .as_array()
            .ok_or_else(|| RawDuplicateError::invalid("duplicate elements must be an array"))?;
        if elements.is_empty() {
            return Err(RawDuplicateError::invalid(
                "duplicate track group elements must not be empty",
            ));
        }
        total = total
            .checked_add(elements.len())
            .ok_or_else(|| RawDuplicateError::invalid("too many duplicate elements"))?;
        if total > 1024 {
            return Err(RawDuplicateError::invalid(
                "duplicate contains more than 1024 elements",
            ));
        }
        let mut source_elements = HashSet::new();
        let mut mapping = HashMap::with_capacity(elements.len());
        for element in elements {
            let object = element.as_object().ok_or_else(|| {
                RawDuplicateError::invalid("duplicate element request must be an object")
            })?;
            if object.len() != 2
                || !object.contains_key("elementId")
                || !object.contains_key("newElementId")
            {
                return Err(RawDuplicateError::invalid(
                    "duplicate element request contains an unknown or missing field",
                ));
            }
            let element_id = non_empty(element["elementId"].as_str(), "elementId")?;
            let new_element_id = non_empty(element["newElementId"].as_str(), "newElementId")?;
            if !source_elements.insert(element_id) {
                return Err(RawDuplicateError::invalid(
                    "elementId must be unique within its source track",
                ));
            }
            if !new_element_ids.insert(new_element_id) {
                return Err(RawDuplicateError::invalid(
                    "newElementId must be globally unique",
                ));
            }
            mapping.insert(element_id, new_element_id);
        }
        requests.push(Request {
            source_track_id,
            new_track_id,
            elements: mapping,
        });
    }
    Ok(requests)
}

fn validate_and_plan<'scene, 'request>(
    scene: &'scene Value,
    requests: &[Request<'request>],
) -> Result<Vec<Plan<'scene, 'request>>, RawDuplicateError> {
    let tracks = scene
        .get("tracks")
        .and_then(Value::as_object)
        .ok_or_else(|| RawDuplicateError::invalid("scene tracks must be an object"))?;
    let main = tracks
        .get("main")
        .filter(|track| track.is_object())
        .ok_or_else(|| RawDuplicateError::invalid("scene main track missing"))?;
    let overlay = tracks
        .get("overlay")
        .and_then(Value::as_array)
        .ok_or_else(|| RawDuplicateError::invalid("overlay tracks must be an array"))?;
    let audio = tracks
        .get("audio")
        .and_then(Value::as_array)
        .ok_or_else(|| RawDuplicateError::invalid("audio tracks must be an array"))?;
    let mut existing_track_ids = HashSet::new();
    let mut existing_element_ids = HashSet::new();
    let mut all_tracks: Vec<(&'static str, &Value)> =
        overlay.iter().map(|track| ("overlay", track)).collect();
    all_tracks.push(("main", main));
    all_tracks.extend(audio.iter().map(|track| ("audio", track)));
    for value in tracks.values() {
        let candidates: Box<dyn Iterator<Item = &Value> + '_> = match value {
            Value::Object(_) => Box::new(std::iter::once(value)),
            Value::Array(values) => Box::new(values.iter()),
            _ => Box::new(std::iter::empty()),
        };
        for track in
            candidates.filter(|track| track.get("id").is_some() || track.get("elements").is_some())
        {
            let track_id = non_empty(track.get("id").and_then(Value::as_str), "existing track id")?;
            existing_track_ids.insert(track_id);
            let elements = track
                .get("elements")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    RawDuplicateError::invalid(format!(
                        "track {track_id} elements must be an array"
                    ))
                })?;
            for element in elements {
                existing_element_ids.insert(non_empty(
                    element.get("id").and_then(Value::as_str),
                    "existing element id",
                )?);
            }
        }
    }
    for request in requests {
        if existing_track_ids.contains(request.new_track_id) {
            return Err(RawDuplicateError::invalid(
                "newTrackId collides with an existing track ID",
            ));
        }
        for new_element_id in request.elements.values() {
            if existing_element_ids.contains(new_element_id) {
                return Err(RawDuplicateError::invalid(
                    "newElementId collides with an existing element ID",
                ));
            }
        }
    }
    let requested: HashMap<&str, &Request<'_>> = requests
        .iter()
        .map(|request| (request.source_track_id, request))
        .collect();
    let mut plans = Vec::with_capacity(requests.len());
    for (group, track) in all_tracks {
        let track_id = non_empty(track.get("id").and_then(Value::as_str), "source track id")?;
        let Some(request) = requested.get(track_id) else {
            continue;
        };
        let track_type = non_empty(
            track.get("type").and_then(Value::as_str),
            "source track type",
        )?;
        if !matches!(
            track_type,
            "video" | "audio" | "text" | "graphic" | "effect"
        ) {
            return Err(RawDuplicateError::invalid(
                "source track type is unsupported",
            ));
        }
        let elements = track
            .get("elements")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                RawDuplicateError::invalid(format!("track {track_id} elements must be an array"))
            })?;
        for element_id in request.elements.keys() {
            match elements
                .iter()
                .filter(|element| element["id"].as_str() == Some(*element_id))
                .count()
            {
                0 => {
                    return Err(RawDuplicateError::missing(format!(
                        "element {element_id} is not on source track {track_id}"
                    )))
                }
                1 => {}
                _ => {
                    return Err(RawDuplicateError::invalid(format!(
                        "source track {track_id} contains ambiguous element ID {element_id}"
                    )))
                }
            }
        }
        let mut selected = Vec::with_capacity(request.elements.len());
        for element in elements {
            let element_id = non_empty(
                element.get("id").and_then(Value::as_str),
                "source element id",
            )?;
            if let Some(new_element_id) = request.elements.get(element_id) {
                selected.push((element, *new_element_id));
            }
        }
        plans.push(Plan {
            group,
            new_track_id: request.new_track_id,
            track_type,
            elements: selected,
        });
    }
    if plans.len() != requests.len() {
        return Err(RawDuplicateError::missing(
            "sourceTrackId does not identify a scene track",
        ));
    }
    Ok(plans)
}

fn default_track(
    id: &str,
    track_type: &str,
    elements: Vec<Value>,
) -> Result<Value, RawDuplicateError> {
    let name = match track_type {
        "video" => "Video track",
        "audio" => "Audio track",
        "text" => "Text track",
        "graphic" => "Graphic track",
        "effect" => "Effect track",
        _ => {
            return Err(RawDuplicateError::invalid(
                "source track type is unsupported",
            ))
        }
    };
    let mut track = json!({"id": id, "type": track_type, "name": name, "elements": elements});
    if matches!(track_type, "video" | "audio") {
        track["muted"] = Value::Bool(false);
    }
    if track_type != "audio" {
        track["hidden"] = Value::Bool(false);
    }
    Ok(track)
}

fn clone_element(source: &Value, new_id: &str) -> Result<Value, RawDuplicateError> {
    non_empty(
        source.get("id").and_then(Value::as_str),
        "source element id",
    )?;
    let mut clone = clone_element_with_namespace(source, new_id, "duplicate")?;
    let name = source
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| RawDuplicateError::invalid("source element name must be a string"))?;
    clone["name"] = Value::String(format!("{name} (copy)"));
    Ok(clone)
}

pub(crate) fn clone_element_with_namespace(
    source: &Value,
    new_id: &str,
    namespace: &str,
) -> Result<Value, RawDuplicateError> {
    let mut clone = source.clone();
    let object = clone
        .as_object_mut()
        .ok_or_else(|| RawDuplicateError::invalid("source element must be an object"))?;
    object.insert("id".into(), Value::String(new_id.to_owned()));
    remap_animations(object, new_id, namespace)?;
    remap_movements(object, new_id, namespace)?;
    Ok(clone)
}

fn remap_animations(
    element: &mut Map<String, Value>,
    new_element_id: &str,
    namespace: &str,
) -> Result<(), RawDuplicateError> {
    let Some(animations) = element.get_mut("animations") else {
        return Ok(());
    };
    if animations.is_null() {
        return Ok(());
    }
    let animations = animations
        .as_object_mut()
        .ok_or_else(|| RawDuplicateError::invalid("animations must be an object or null"))?;
    for (path, property) in animations {
        if path.starts_with("__") {
            continue;
        }
        let Some(property) = property.as_object_mut() else {
            continue;
        };
        let mut channels = Vec::new();
        if property.contains_key("keys") {
            channels.push(property);
        } else {
            for component in property.values_mut() {
                if component
                    .as_object()
                    .is_some_and(|object| object.contains_key("keys"))
                {
                    if let Some(component) = component.as_object_mut() {
                        channels.push(component);
                    }
                }
            }
        }
        let mut ids = HashMap::<String, String>::new();
        for channel in channels {
            let keys = channel
                .get_mut("keys")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| {
                    RawDuplicateError::invalid("recognized animation keys must be an array")
                })?;
            for key in keys {
                let key = key
                    .as_object_mut()
                    .ok_or_else(|| RawDuplicateError::invalid("animation key must be an object"))?;
                let old_id = non_empty(key.get("id").and_then(Value::as_str), "animation key id")?
                    .to_owned();
                let replacement = match ids.get(&old_id) {
                    Some(id) => id.clone(),
                    None => {
                        let id = derived_id(
                            namespace,
                            &[
                                Value::String(new_element_id.into()),
                                Value::String("animation".into()),
                                Value::String(path.clone()),
                                Value::String(old_id.clone()),
                            ],
                        )?;
                        ids.insert(old_id.clone(), id.clone());
                        id
                    }
                };
                key.insert("id".into(), Value::String(replacement));
            }
        }
    }
    Ok(())
}

fn remap_movements(
    element: &mut Map<String, Value>,
    new_element_id: &str,
    namespace: &str,
) -> Result<(), RawDuplicateError> {
    let Some(movements) = element.get_mut("movements") else {
        return Ok(());
    };
    if movements.is_null() {
        return Ok(());
    }
    let movements = movements
        .as_array_mut()
        .ok_or_else(|| RawDuplicateError::invalid("movements must be an array or null"))?;
    for (index, movement) in movements.iter_mut().enumerate() {
        let movement = movement
            .as_object_mut()
            .ok_or_else(|| RawDuplicateError::invalid("movement must be an object"))?;
        let old_id =
            non_empty(movement.get("id").and_then(Value::as_str), "movement id")?.to_owned();
        movement.insert(
            "id".into(),
            Value::String(derived_id(
                namespace,
                &[
                    Value::String(new_element_id.into()),
                    Value::String("movement".into()),
                    Value::from(index as u64),
                    Value::String(old_id),
                ],
            )?),
        );
    }
    Ok(())
}

fn derived_id(namespace: &str, parts: &[Value]) -> Result<String, RawDuplicateError> {
    let bytes = serde_json::to_vec(parts).map_err(|error| {
        RawDuplicateError::invalid(format!("duplicate ID serialization failed: {error}"))
    })?;
    Ok(format!("{namespace}-{:x}", Sha256::digest(bytes)))
}

fn scene_payload<'a>(document: &'a Value, scene_id: &str) -> Option<&'a Value> {
    document
        .get("scenes")?
        .as_array()?
        .iter()
        .find_map(|entry| {
            if entry.get("sceneId")?.as_str() != Some(scene_id) {
                return None;
            }
            let payload = entry.get("payload")?;
            Some(payload.get("scenePayload").unwrap_or(payload))
        })
}

fn non_empty<'a>(value: Option<&'a str>, field: &str) -> Result<&'a str, RawDuplicateError> {
    value
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RawDuplicateError::invalid(format!("{field} must be a non-empty string")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document() -> Value {
        json!({"scenes":[{"sceneId":"scene","payload":{"scenePayload":{
            "tracks":{"overlay":[{"id":"text-source","type":"text","name":"Source text","hidden":true,"opaqueTrack":true,"elements":[
                {"id":"later","type":"future-element","name":"Later","startTime":20,"duration":10,"opaque":{"keep":[1,true]},"animations":{"position":{"x":{"keys":[{"id":"same","tick":1}]},"y":{"keys":[{"id":"same","tick":2}]},"metadata":"keep"}},"movements":[{"id":"move","future":true}],"retime":{"points":[{"id":"retime"}]}}
            ]}],"main":{"id":"main","type":"video","name":"Main","hidden":true,"muted":true,"elements":[
                {"id":"first","type":"gauge","name":"First","startTime":0,"duration":10,"animations":null,"movements":null},
                {"id":"second","type":"future-element","name":"Second","startTime":10,"duration":10}
            ]},"audio":[]},"opaqueScene":{"keep":true}
        }}}]})
    }

    fn command(groups: Value) -> Value {
        json!({"kind":"timeline.duplicate","sceneId":"scene","payload":{"payloadVersion":1,"tracks":groups}})
    }

    #[test]
    fn preserves_raw_source_and_uses_source_order_with_default_tracks() {
        let source = document();
        let (_, result) = execute(&source, &command(json!([
            {"sourceTrackId":"main","newTrackId":"main-copy","elements":[{"elementId":"second","newElementId":"second-copy"},{"elementId":"first","newElementId":"first-copy"}]},
            {"sourceTrackId":"text-source","newTrackId":"text-copy","elements":[{"elementId":"later","newElementId":"later-copy"}]}
        ]))).unwrap();
        let tracks = &result["tracks"];
        assert_eq!(tracks["main"]["hidden"], true);
        assert_eq!(tracks["overlay"][2]["hidden"], true);
        assert_eq!(tracks["overlay"][0]["id"], "main-copy");
        assert_eq!(tracks["overlay"][0]["name"], "Video track");
        assert_eq!(tracks["overlay"][0]["hidden"], false);
        assert_eq!(tracks["overlay"][0]["muted"], false);
        assert_eq!(tracks["overlay"][0]["elements"][0]["id"], "first-copy");
        assert_eq!(tracks["overlay"][0]["elements"][1]["id"], "second-copy");
        assert_eq!(tracks["overlay"][1]["id"], "text-copy");
        assert_eq!(tracks["overlay"][1]["name"], "Text track");
        assert_eq!(tracks["overlay"][1]["hidden"], false);
        assert_eq!(
            tracks["main"],
            source["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]
        );
    }

    #[test]
    fn remaps_only_declared_nested_ids_and_rejects_late_missing_source_atomically() {
        let source = document();
        let (_, result) = execute(&source, &command(json!([
            {"sourceTrackId":"text-source","newTrackId":"text-copy","elements":[{"elementId":"later","newElementId":"later-copy"}]}
        ]))).unwrap();
        let clone = &result["tracks"]["overlay"][0]["elements"][0];
        assert_eq!(clone["id"], "later-copy");
        assert_eq!(clone["name"], "Later (copy)");
        assert_eq!(clone["opaque"], json!({"keep":[1,true]}));
        assert_eq!(clone["retime"]["points"][0]["id"], "retime");
        assert_eq!(clone["animations"]["position"]["metadata"], "keep");
        assert_eq!(
            clone["animations"]["position"]["x"]["keys"][0]["id"],
            clone["animations"]["position"]["y"]["keys"][0]["id"]
        );
        assert_ne!(
            clone["animations"]["position"]["x"]["keys"][0]["id"],
            "same"
        );
        assert_ne!(clone["movements"][0]["id"], "move");
        assert!(execute(&source, &command(json!([
            {"sourceTrackId":"main","newTrackId":"valid","elements":[{"elementId":"first","newElementId":"valid-element"}]},
            {"sourceTrackId":"text-source","newTrackId":"invalid","elements":[{"elementId":"missing","newElementId":"missing-copy"}]}
        ]))).is_err());
    }
}
