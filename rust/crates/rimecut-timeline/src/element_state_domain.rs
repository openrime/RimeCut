//! Lossless element flags and atomic source-audio extraction/recovery.
//!
//! Source guards resolve a track before resolving its elements. Flag writes retain
//! every raw field; extraction projects only audio-owned fields and delegates all
//! placement and scene identity validation to the canonical insertion owner.
use crate::edit_exec::{EditExecOutcome, EditRejection};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

pub(crate) fn execute(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = nonempty(&command["sceneId"]) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let intent = match parse(command) {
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
    let Some((_, track)) = resolve_track(scene, intent.element_id, intent.source_track_id) else {
        return reject("element-not-found", "source track or element not found");
    };
    let Some(elements) = track["elements"].as_array() else {
        return reject("payload-invalid", "source track elements must be an array");
    };
    let targets = elements
        .iter()
        .filter(|element| element["id"].as_str() == Some(intent.element_id));
    let Some(first) = targets.clone().next() else {
        return reject("element-not-found", "element not found on source track");
    };
    let (mut draft, hidden, enabled) = match intent.action {
        Action::State { hidden, enabled } => {
            if targets.clone().any(|element| {
                (hidden.is_some() && !is_visual(element))
                    || (enabled.is_some() && element["type"].as_str() != Some("video"))
            }) {
                return reject(
                    "payload-invalid",
                    "element does not support requested state",
                );
            }
            (scene.clone(), hidden, enabled)
        }
        Action::Toggle {
            audio_id,
            new_track_id,
            media_available,
            media_has_audio,
        } => {
            if targets
                .clone()
                .any(|element| element["type"].as_str() != Some("video"))
            {
                return reject("payload-invalid", "source audio requires a video element");
            }
            if first["isSourceAudioEnabled"].as_bool() == Some(false) {
                // Recovery never consumes asset capabilities or allocated identities.
                // Detached audio remains a separate user-editable element.
                (scene.clone(), None, Some(true))
            } else {
                if !media_available || media_has_audio == Some(false) {
                    return reject("payload-invalid", "source media audio is unavailable");
                }
                let audio = match project_audio(first, audio_id) {
                    Ok(audio) => audio,
                    Err(detail) => return reject("payload-invalid", detail),
                };
                let insertion = json!({
                    "payloadVersion": 1,
                    "element": audio,
                    "elementData": audio,
                    "placement": {"mode":"auto", "newTrackId":new_track_id, "trackType":"audio"}
                });
                let inserted = match crate::insert_domain::apply(document, scene, &insertion) {
                    Ok((inserted, _)) => inserted,
                    Err(detail) => return reject("payload-invalid", &detail),
                };
                (inserted, None, Some(false))
            }
        }
    };
    // Placement may insert a track at audio index zero. Resolve the original
    // guarded track again, rather than retaining an index across insertion.
    let Some((location, _)) = resolve_track(&draft, intent.element_id, intent.source_track_id)
    else {
        return reject(
            "element-not-found",
            "source element vanished during extraction",
        );
    };
    let Some(elements) = elements_mut(&mut draft, location) else {
        return reject("payload-invalid", "source track elements must be an array");
    };
    for element in elements
        .iter_mut()
        .filter(|element| element["id"].as_str() == Some(intent.element_id))
    {
        let Some(object) = element.as_object_mut() else {
            return reject("payload-invalid", "source element must be an object");
        };
        if let Some(hidden) = hidden {
            object.insert("hidden".into(), Value::Bool(hidden));
        }
        if let Some(enabled) = enabled {
            object.insert("isSourceAudioEnabled".into(), Value::Bool(enabled));
        }
    }
    EditExecOutcome::Applied {
        scene_id: scene_id.into(),
        scene_payload: draft,
    }
}

struct Intent<'a> {
    element_id: &'a str,
    source_track_id: Option<&'a str>,
    action: Action<'a>,
}
enum Action<'a> {
    State {
        hidden: Option<bool>,
        enabled: Option<bool>,
    },
    Toggle {
        audio_id: &'a str,
        new_track_id: &'a str,
        media_available: bool,
        media_has_audio: Option<bool>,
    },
}
fn parse(command: &Value) -> Result<Intent<'_>, &'static str> {
    let payload = &command["payload"];
    let object = payload.as_object().ok_or("payload must be an object")?;
    let toggle = command["kind"].as_str() == Some("timeline.toggle-source-audio");
    if object.keys().any(|key| {
        !matches!(
            key.as_str(),
            "payloadVersion" | "elementId" | "sourceTrackId"
        ) && if toggle {
            !matches!(
                key.as_str(),
                "audioElementId" | "newTrackId" | "mediaAvailable" | "mediaHasAudio"
            )
        } else {
            !matches!(key.as_str(), "hidden" | "isSourceAudioEnabled")
        }
    }) {
        return Err("unknown payload field");
    }
    if payload["payloadVersion"].as_i64() != Some(1) {
        return Err("payloadVersion must be 1");
    }
    let element_id = nonempty(&payload["elementId"]).ok_or("elementId must be nonempty")?;
    let source_track_id = match payload.get("sourceTrackId") {
        None if !toggle => None,
        Some(value) => Some(nonempty(value).ok_or("sourceTrackId must be nonempty")?),
        None => return Err("sourceTrackId required"),
    };
    let action = if toggle {
        Action::Toggle {
            audio_id: nonempty(&payload["audioElementId"])
                .ok_or("audioElementId must be nonempty")?,
            new_track_id: nonempty(&payload["newTrackId"]).ok_or("newTrackId must be nonempty")?,
            media_available: payload["mediaAvailable"]
                .as_bool()
                .ok_or("mediaAvailable must be boolean")?,
            media_has_audio: optional_bool(payload, "mediaHasAudio")?,
        }
    } else {
        let hidden = optional_bool(payload, "hidden")?;
        let enabled = optional_bool(payload, "isSourceAudioEnabled")?;
        if hidden.is_none() && enabled.is_none() {
            return Err("at least one state field required");
        }
        Action::State { hidden, enabled }
    };
    Ok(Intent {
        element_id,
        source_track_id,
        action,
    })
}
fn optional_bool(payload: &Value, name: &str) -> Result<Option<bool>, &'static str> {
    payload
        .get(name)
        .map(|value| {
            value
                .as_bool()
                .ok_or("state and capability flags must be boolean")
        })
        .transpose()
}
fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}
fn is_visual(element: &Value) -> bool {
    matches!(
        element["type"].as_str(),
        Some("video" | "image" | "text" | "sticker" | "gauge" | "graphic")
    )
}
type TrackLocation = (&'static str, usize);
fn resolve_track<'a>(
    scene: &'a Value,
    element_id: &str,
    source_track_id: Option<&str>,
) -> Option<(TrackLocation, &'a Value)> {
    let tracks = scene.get("tracks")?;
    let ordered = tracks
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
        }));
    if let Some(id) = source_track_id {
        // A wrong source must not fall through to another track containing the ID.
        ordered
            .into_iter()
            .find(|(_, track)| track["id"].as_str() == Some(id))
    } else {
        ordered.into_iter().find(|(_, track)| {
            track["elements"].as_array().is_some_and(|elements| {
                elements
                    .iter()
                    .any(|element| element["id"].as_str() == Some(element_id))
            })
        })
    }
}
fn elements_mut(scene: &mut Value, (group, index): TrackLocation) -> Option<&mut Vec<Value>> {
    let tracks = scene.get_mut("tracks")?;
    let track = if group == "main" {
        tracks.get_mut("main")?
    } else {
        tracks.get_mut(group)?.as_array_mut()?.get_mut(index)?
    };
    track.get_mut("elements")?.as_array_mut()
}
fn project_audio(source: &Value, audio_id: &str) -> Result<Value, &'static str> {
    let volume = source["params"]
        .get("volume")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or(json!(0));
    if !volume.as_f64().is_some_and(f64::is_finite) {
        return Err("volume must be finite number");
    }
    let muted = source["params"]
        .get("muted")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or(json!(false));
    if !muted.is_boolean() {
        return Err("muted must be boolean");
    }
    let mut audio = Map::new();
    audio.insert("id".into(), json!(audio_id));
    audio.insert("type".into(), json!("audio"));
    audio.insert("sourceType".into(), json!("upload"));
    for key in [
        "mediaId",
        "name",
        "startTime",
        "duration",
        "trimStart",
        "trimEnd",
        "sourceDuration",
        "retime",
    ] {
        if let Some(value) = source.get(key) {
            audio.insert(key.into(), value.clone());
        }
    }
    audio.insert("params".into(), json!({"volume":volume, "muted":muted}));
    if let Some(volume) = source
        .get("animations")
        .and_then(|animations| animations.get("volume"))
        .filter(|volume| !volume.is_null())
    {
        audio.insert(
            "animations".into(),
            json!({"volume":clone_volume(volume, audio_id)}),
        );
    }
    Ok(Value::Object(audio))
}

// Clone complete channels, including extrapolation, handles and vendor metadata.
// Only channel.keys[*].id denotes a key identity; arbitrary metadata IDs do not.
// A shared old-ID map keeps composite components synchronized. The first-encounter
// order is deterministic (serde_json object order), seeded solely by audio ID.
fn clone_volume(volume: &Value, audio_id: &str) -> Value {
    let mut result = volume.clone();
    let old_ids: HashSet<&str> = volume_channels(volume)
        .flat_map(|channel| channel["keys"].as_array().into_iter().flatten())
        .filter_map(|key| key["id"].as_str())
        .collect();
    let mut mapped = HashMap::new();
    let mut index = 0usize;
    for channel in volume_channels(volume) {
        for key in channel["keys"].as_array().into_iter().flatten() {
            let Some(old_id) = key["id"].as_str() else {
                continue;
            };
            if mapped.contains_key(old_id) {
                continue;
            }
            let mut new_id = format!("{audio_id}:volume:{index}");
            // Even a source already using our namespace receives a fresh identity.
            while old_ids.contains(new_id.as_str()) {
                new_id.push(':');
            }
            mapped.insert(old_id, new_id);
            index += 1;
        }
    }
    if result.get("keys").is_some_and(Value::is_array) {
        remap_channel(&mut result, &mapped);
    } else if let Some(object) = result.as_object_mut() {
        for channel in object.values_mut() {
            remap_channel(channel, &mapped);
        }
    }
    result
}
fn volume_channels(volume: &Value) -> impl Iterator<Item = &Value> {
    let leaf = volume.get("keys").is_some_and(Value::is_array);
    std::iter::once(volume).filter(move |_| leaf).chain(
        volume
            .as_object()
            .into_iter()
            .flat_map(|object| object.values())
            .filter(move |channel| !leaf && channel.get("keys").is_some_and(Value::is_array)),
    )
}
fn remap_channel(channel: &mut Value, mapped: &HashMap<&str, String>) {
    let Some(keys) = channel.get_mut("keys").and_then(Value::as_array_mut) else {
        return;
    };
    for key in keys {
        let replacement = key
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| mapped.get(id));
        if let Some(id) = replacement {
            if let Some(object) = key.as_object_mut() {
                object.insert("id".into(), json!(id));
            }
        }
    }
}
fn reject(reason: &str, detail: &str) -> EditExecOutcome {
    EditExecOutcome::Rejected(EditRejection {
        reason: reason.into(),
        detail: detail.into(),
    })
}
