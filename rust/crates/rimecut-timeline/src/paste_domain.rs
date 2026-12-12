//! Atomic clipboard placement over complete, portable raw element snapshots.
use crate::duplicate_domain::clone_element_with_namespace;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const MAX_SAFE: i64 = 9_007_199_254_740_991;
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PasteError {
    pub reason: &'static str,
    pub detail: String,
}
impl PasteError {
    fn invalid(detail: impl Into<String>) -> Self {
        Self {
            reason: "payload-invalid",
            detail: detail.into(),
        }
    }
}
type Result<T, E = PasteError> = std::result::Result<T, E>;
#[derive(Clone, Copy, Debug)]
enum Location {
    Main,
    Overlay(usize),
    Audio(usize),
}
struct Group<'a> {
    source_id: &'a str,
    new_track_id: &'a str,
    kind: &'a str,
    items: Vec<(&'a str, &'a Value)>,
}

pub(crate) fn execute(document: &Value, command: &Value) -> Result<(String, Value)> {
    let scene_id = id(&command["sceneId"], "sceneId")?;
    let payload = exact(
        &command["payload"],
        &["payloadVersion", "time", "tracks"],
        "paste payload",
    )?;
    if payload.get("payloadVersion").and_then(Value::as_u64) != Some(1) {
        return Err(PasteError::invalid("payloadVersion must be exactly 1"));
    }
    let time = signed(&command["payload"]["time"], "time")?;
    let source = scene_payload(document, scene_id).ok_or_else(|| PasteError {
        reason: "scene-not-found",
        detail: format!("paste scene {scene_id} missing"),
    })?;
    let groups = parse_groups(&command["payload"]["tracks"])?;
    let (mut track_ids, mut element_ids) = occupied_ids(source)?;
    let mut min_start = MAX_SAFE;
    for group in &groups {
        if !track_ids.insert(group.new_track_id) {
            return Err(PasteError::invalid(
                "newTrackId collides with an existing or requested track ID",
            ));
        }
        for (new_id, data) in &group.items {
            if !element_ids.insert(*new_id) {
                return Err(PasteError::invalid(
                    "newElementId collides with an existing or requested element ID",
                ));
            }
            validate_data(data, group.kind)?;
            validate_media(document, data)?;
            min_start = min_start.min(signed(&data["startTime"], "startTime")?);
        }
    }
    // Groups are applied in clipboard first-occurrence order against a private draft.
    let mut draft = source.clone();
    for group in groups {
        let mut copies = Vec::with_capacity(group.items.len());
        for (new_id, data) in group.items {
            let offset = safe(
                i128::from(signed(&data["startTime"], "startTime")?) - i128::from(min_start),
                "relative start",
            )?;
            let start = safe(i128::from(time) + i128::from(offset), "paste start")?.max(0);
            let mut copy = clone_element_with_namespace(data, new_id, "paste")
                .map_err(|error| PasteError::invalid(error.detail))?;
            copy["startTime"] = Value::from(start);
            interval(&copy)?;
            copies.push(copy);
        }
        let target = choose_track(&draft, group.source_id, group.kind, &copies)?;
        if let Some(location) = target {
            if matches!(location, Location::Main) {
                shift_main_group(&draft, &mut copies)?;
            }
            let destination = track_mut(&mut draft, location)?;
            destination
                .get_mut("elements")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| PasteError::invalid("destination track elements must be an array"))?
                .extend(copies);
        } else {
            let track = default_track(group.new_track_id, group.kind, copies)?;
            let key = if group.kind == "audio" {
                "audio"
            } else {
                "overlay"
            };
            draft
                .get_mut("tracks")
                .and_then(|tracks| tracks.get_mut(key))
                .and_then(Value::as_array_mut)
                .ok_or_else(|| PasteError::invalid(format!("{key} tracks must be an array")))?
                .insert(0, track);
        }
    }
    Ok((scene_id.to_owned(), draft))
}

fn parse_groups(value: &Value) -> Result<Vec<Group<'_>>> {
    let groups = value
        .as_array()
        .filter(|groups| !groups.is_empty() && groups.len() <= 1024)
        .ok_or_else(|| PasteError::invalid("tracks must contain 1..=1024 groups"))?;
    let mut sources = HashSet::new();
    let mut new_tracks = HashSet::new();
    let mut new_elements = HashSet::new();
    let mut total = 0usize;
    let mut result = Vec::with_capacity(groups.len());
    for group in groups {
        exact(
            group,
            &["sourceTrackId", "newTrackId", "trackType", "elements"],
            "paste track group",
        )?;
        let source_id = id(&group["sourceTrackId"], "sourceTrackId")?;
        let new_track_id = id(&group["newTrackId"], "newTrackId")?;
        let kind = id(&group["trackType"], "trackType")?;
        if !matches!(kind, "video" | "audio" | "text" | "graphic" | "effect") {
            return Err(PasteError::invalid("unsupported paste trackType"));
        }
        if !sources.insert(source_id) || !new_tracks.insert(new_track_id) {
            return Err(PasteError::invalid(
                "sourceTrackId and newTrackId must be unique",
            ));
        }
        let elements = group["elements"]
            .as_array()
            .filter(|elements| !elements.is_empty())
            .ok_or_else(|| PasteError::invalid("paste group elements must not be empty"))?;
        total = total
            .checked_add(elements.len())
            .filter(|total| *total <= 1024)
            .ok_or_else(|| PasteError::invalid("paste contains more than 1024 elements"))?;
        let mut items = Vec::with_capacity(elements.len());
        for item in elements {
            exact(item, &["newElementId", "elementData"], "paste element item")?;
            let new_id = id(&item["newElementId"], "newElementId")?;
            if !new_elements.insert(new_id) {
                return Err(PasteError::invalid("newElementId must be globally unique"));
            }
            items.push((new_id, &item["elementData"]));
        }
        result.push(Group {
            source_id,
            new_track_id,
            kind,
            items,
        });
    }
    Ok(result)
}

fn exact<'a>(value: &'a Value, fields: &[&str], label: &str) -> Result<&'a Map<String, Value>> {
    let object = value
        .as_object()
        .ok_or_else(|| PasteError::invalid(format!("{label} must be an object")))?;
    if object.len() != fields.len() || fields.iter().any(|field| !object.contains_key(*field)) {
        return Err(PasteError::invalid(format!(
            "{label} has an unknown or missing field"
        )));
    }
    Ok(object)
}
fn id<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| PasteError::invalid(format!("{field} must be a non-empty string")))
}
fn signed(value: &Value, field: &str) -> Result<i64> {
    value
        .as_i64()
        .filter(|value| (-MAX_SAFE..=MAX_SAFE).contains(value))
        .ok_or_else(|| PasteError::invalid(format!("{field} must be a signed safe integer")))
}
fn nonnegative(value: &Value, field: &str) -> Result<i64> {
    signed(value, field).and_then(|value| {
        if value < 0 {
            Err(PasteError::invalid(format!("{field} must be nonnegative")))
        } else {
            Ok(value)
        }
    })
}
fn safe(value: i128, field: &str) -> Result<i64> {
    if !(-i128::from(MAX_SAFE)..=i128::from(MAX_SAFE)).contains(&value) {
        return Err(PasteError::invalid(format!(
            "{field} exceeds safe integer ticks"
        )));
    }
    Ok(value as i64)
}
fn interval(element: &Value) -> Result<(i64, i64)> {
    let start = signed(&element["startTime"], "startTime")?;
    let duration = nonnegative(&element["duration"], "duration")?;
    Ok((
        start,
        safe(i128::from(start) + i128::from(duration), "element end")?,
    ))
}
fn validate_data(data: &Value, track_type: &str) -> Result<()> {
    let object = data
        .as_object()
        .ok_or_else(|| PasteError::invalid("elementData must be an object"))?;
    if object.contains_key("id") || !data["name"].is_string() || !data["params"].is_object() {
        return Err(PasteError::invalid(
            "elementData requires name/params and must not contain id",
        ));
    }
    let kind = id(&data["type"], "element type")?;
    let compatible = match kind {
        "video" | "image" | "template-clip" => Some("video"),
        "audio" => Some("audio"),
        "text" => Some("text"),
        "graphic" | "sticker" | "gauge" => Some("graphic"),
        "effect" => Some("effect"),
        _ => None,
    };
    if compatible.is_some_and(|expected| expected != track_type) {
        return Err(PasteError::invalid(
            "clipboard element is incompatible with trackType",
        ));
    }
    interval(data)?;
    nonnegative(&data["trimStart"], "trimStart")?;
    nonnegative(&data["trimEnd"], "trimEnd")?;
    crate::payload::assert_no_pixel_payload(data)
        .map_err(|error| PasteError::invalid(error.to_string()))?;
    portable(data)
}
fn portable(value: &Value) -> Result<()> {
    match value {
        Value::Object(object) => {
            for (key, value) in object {
                if matches!(
                    key.to_lowercase().as_str(),
                    "buffer" | "nativehandle" | "texturehandle"
                ) {
                    return Err(PasteError::invalid(format!(
                        "runtime field {key} is not portable"
                    )));
                }
                portable(value)?;
            }
        }
        Value::Array(values) => {
            for value in values {
                portable(value)?;
            }
        }
        _ => {}
    }
    Ok(())
}
fn occupied_ids(scene: &Value) -> Result<(HashSet<&str>, HashSet<&str>)> {
    let tracks = scene
        .get("tracks")
        .and_then(Value::as_object)
        .ok_or_else(|| PasteError::invalid("scene tracks must be an object"))?;
    // Validate the normal placement containers even if only extra containers carry IDs.
    ordered_tracks(scene)?;
    let mut track_ids = HashSet::new();
    let mut element_ids = HashSet::new();
    for group in tracks.values() {
        let candidates: Vec<&Value> = match group {
            Value::Array(values) => values.iter().collect(),
            Value::Object(_) => vec![group],
            _ => Vec::new(),
        };
        for track in candidates {
            if track.get("id").is_none() && track.get("elements").is_none() {
                continue;
            }
            let track_id = id(&track["id"], "existing track id")?;
            if !track_ids.insert(track_id) {
                return Err(PasteError::invalid("scene has ambiguous track IDs"));
            }
            for element in elements(track)? {
                element_ids.insert(id(&element["id"], "existing element id")?);
            }
        }
    }
    Ok((track_ids, element_ids))
}
fn elements(track: &Value) -> Result<&Vec<Value>> {
    track
        .get("elements")
        .and_then(Value::as_array)
        .ok_or_else(|| PasteError::invalid("track elements must be an array"))
}
fn ordered_tracks(scene: &Value) -> Result<Vec<(Location, &Value)>> {
    let tracks = scene
        .get("tracks")
        .and_then(Value::as_object)
        .ok_or_else(|| PasteError::invalid("scene tracks must be an object"))?;
    let overlay = tracks
        .get("overlay")
        .and_then(Value::as_array)
        .ok_or_else(|| PasteError::invalid("overlay tracks must be an array"))?;
    let main = tracks
        .get("main")
        .filter(|track| track.is_object())
        .ok_or_else(|| PasteError::invalid("main track must be an object"))?;
    let audio = tracks
        .get("audio")
        .and_then(Value::as_array)
        .ok_or_else(|| PasteError::invalid("audio tracks must be an array"))?;
    Ok(overlay
        .iter()
        .enumerate()
        .map(|(i, track)| (Location::Overlay(i), track))
        .chain(std::iter::once((Location::Main, main)))
        .chain(
            audio
                .iter()
                .enumerate()
                .map(|(i, track)| (Location::Audio(i), track)),
        )
        .collect())
}
fn can_place(track: &Value, kind: &str, incoming: &[Value]) -> Result<bool> {
    if track["type"].as_str() != Some(kind) {
        return Ok(false);
    }
    for element in elements(track)? {
        let (old_start, old_end) = interval(element)?;
        for copy in incoming {
            let (start, end) = interval(copy)?;
            if start < old_end && end > old_start {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
fn choose_track(
    scene: &Value,
    source_id: &str,
    kind: &str,
    incoming: &[Value],
) -> Result<Option<Location>> {
    let tracks = ordered_tracks(scene)?;
    if let Some(index) = tracks
        .iter()
        .position(|(_, track)| track["id"].as_str() == Some(source_id))
    {
        if let Some((location, above)) = index.checked_sub(1).and_then(|i| tracks.get(i)) {
            if can_place(above, kind, incoming)? {
                return Ok(Some(*location));
            }
        }
    }
    for (location, track) in tracks {
        if can_place(track, kind, incoming)? {
            return Ok(Some(location));
        }
    }
    Ok(None)
}
fn track_mut(scene: &mut Value, location: Location) -> Result<&mut Value> {
    match location {
        Location::Main => scene
            .get_mut("tracks")
            .and_then(|tracks| tracks.get_mut("main")),
        Location::Overlay(index) => scene
            .get_mut("tracks")
            .and_then(|tracks| tracks.get_mut("overlay"))
            .and_then(Value::as_array_mut)
            .and_then(|tracks| tracks.get_mut(index)),
        Location::Audio(index) => scene
            .get_mut("tracks")
            .and_then(|tracks| tracks.get_mut("audio"))
            .and_then(Value::as_array_mut)
            .and_then(|tracks| tracks.get_mut(index)),
    }
    .ok_or_else(|| PasteError::invalid("destination track disappeared"))
}
fn shift_main_group(scene: &Value, copies: &mut [Value]) -> Result<()> {
    let earliest = copies
        .iter()
        .map(|copy| signed(&copy["startTime"], "paste start"))
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .min()
        .ok_or_else(|| PasteError::invalid("empty paste group"))?;
    let existing = elements(&scene["tracks"]["main"])?;
    let old_earliest = existing
        .iter()
        .map(|element| signed(&element["startTime"], "main start"))
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .min();
    if old_earliest.is_none_or(|old| earliest <= old) {
        for copy in copies {
            copy["startTime"] = Value::from(
                safe(
                    i128::from(signed(&copy["startTime"], "paste start")?) - i128::from(earliest),
                    "main paste start",
                )?
                .max(0),
            );
            interval(copy)?;
        }
    }
    Ok(())
}
fn default_track(id: &str, kind: &str, copies: Vec<Value>) -> Result<Value> {
    let name = match kind {
        "video" => "Video track",
        "audio" => "Audio track",
        "text" => "Text track",
        "graphic" => "Graphic track",
        "effect" => "Effect track",
        _ => return Err(PasteError::invalid("unsupported trackType")),
    };
    let mut track = json!({"id":id,"type":kind,"name":name,"elements":copies});
    if kind != "audio" {
        track["hidden"] = json!(false);
    }
    if matches!(kind, "video" | "audio") {
        track["muted"] = json!(false);
    }
    Ok(track)
}
fn validate_media(document: &Value, element: &Value) -> Result<()> {
    let require_media = |value: &Value| -> Result<()> {
        let media_id = id(value, "mediaId")?;
        if !document["media"].as_array().is_some_and(|media| {
            media
                .iter()
                .any(|entry| entry["mediaId"].as_str() == Some(media_id))
        }) {
            return Err(PasteError::invalid(format!(
                "clipboard media {media_id} is unavailable in target project"
            )));
        }
        Ok(())
    };
    match element["type"].as_str() {
        Some("video" | "image") => require_media(&element["mediaId"]),
        Some("audio") => match element["sourceType"].as_str() {
            Some("upload") => require_media(&element["mediaId"]),
            Some("library") => {
                let url = id(&element["sourceUrl"], "library sourceUrl")?;
                if url.trim_start().to_ascii_lowercase().starts_with("blob:")
                    || url.trim_start().to_ascii_lowercase().starts_with("data:")
                {
                    Err(PasteError::invalid("library sourceUrl must be portable"))
                } else {
                    Ok(())
                }
            }
            _ => Err(PasteError::invalid(
                "audio sourceType must be upload or library",
            )),
        },
        Some("template-clip") => {
            let template_id = id(&element["templateId"], "templateId")?;
            if let Some(overrides) = element.get("mediaOverrides") {
                for target in overrides
                    .as_object()
                    .ok_or_else(|| PasteError::invalid("mediaOverrides must be an object"))?
                    .values()
                {
                    require_media(target)?;
                }
            }
            if let Some(scene) = element.get("templateScene") {
                let tracks = scene
                    .get("tracks")
                    .and_then(Value::as_object)
                    .ok_or_else(|| PasteError::invalid("templateScene tracks must be an object"))?;
                for group in tracks.values() {
                    let list: Vec<&Value> = match group {
                        Value::Array(values) => values.iter().collect(),
                        Value::Object(_) => vec![group],
                        _ => Vec::new(),
                    };
                    for track in list {
                        if track.get("elements").is_none() {
                            continue;
                        }
                        for nested in elements(track)? {
                            validate_media(document, nested)?;
                        }
                    }
                }
                Ok(())
            } else if document["scenes"].as_array().is_some_and(|scenes| {
                scenes
                    .iter()
                    .any(|scene| scene["sceneId"].as_str() == Some(template_id))
            }) {
                Ok(())
            } else {
                Err(PasteError::invalid(
                    "template snapshot and target scene are missing",
                ))
            }
        }
        _ => Ok(()),
    }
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
