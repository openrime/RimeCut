//! Lossless bookmark intent execution. Frame policy belongs to the shared time crate.
use crate::edit_exec::{EditExecOutcome, EditRejection};
use serde_json::{Map, Value};

const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;

pub(crate) fn execute(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = command["sceneId"].as_str().filter(|id| !id.is_empty()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let (action, mut tick, mut destination, updates, snap) = match parse(&command["payload"]) {
        Ok(intent) => intent,
        Err(detail) => return reject("payload-invalid", detail),
    };
    if snap {
        let Some(rate) = frame_rate(document) else {
            return reject("payload-invalid", "invalid FPS");
        };
        let Some(snapped) = snap_tick(tick, rate) else {
            return reject("payload-invalid", "invalid FPS or snap overflow");
        };
        tick = snapped;
        if let Some(to) = destination {
            let Some(snapped) = snap_tick(to, rate) else {
                return reject("payload-invalid", "invalid FPS or snap overflow");
            };
            destination = Some(snapped);
        }
    }
    let Some(entry) = document["scenes"].as_array().and_then(|scenes| {
        scenes
            .iter()
            .find(|scene| scene["sceneId"].as_str() == Some(scene_id))
    }) else {
        return reject("scene-not-found", "scene not found");
    };
    let mut scene = entry["payload"]
        .get("scenePayload")
        .unwrap_or(&entry["payload"])
        .clone();
    let Some(bookmarks) = scene.get_mut("bookmarks").and_then(Value::as_array_mut) else {
        return reject("payload-invalid", "bookmarks must be array");
    };
    if bookmarks.iter().any(|bookmark| !valid_bookmark(bookmark)) {
        return reject("payload-invalid", "invalid bookmark array");
    }
    let index = bookmarks
        .iter()
        .position(|bookmark| bookmark["time"].as_i64() == Some(tick));
    match action {
        "toggle" => {
            if let Some(index) = index {
                bookmarks.remove(index);
            } else {
                bookmarks.push(serde_json::json!({"time":tick}));
                stable_sort(bookmarks);
            }
        }
        "remove" => {
            if index.is_none() {
                return reject("element-not-found", "bookmark not found");
            }
            bookmarks.retain(|bookmark| bookmark["time"].as_i64() != Some(tick));
        }
        "update" => {
            let Some(index) = index else {
                return reject("element-not-found", "bookmark not found");
            };
            let Some(bookmark) = bookmarks[index].as_object_mut() else {
                return reject("payload-invalid", "bookmark must be an object");
            };
            let Some(updates) = updates else {
                return reject("payload-invalid", "updates object required");
            };
            for (key, value) in updates {
                if value.is_null() {
                    bookmark.remove(key);
                } else {
                    bookmark.insert(key.clone(), value.clone());
                }
            }
        }
        "move" => {
            let Some(index) = index else {
                return reject("element-not-found", "bookmark not found");
            };
            let Some(destination) = destination else {
                return reject("payload-invalid", "destination required");
            };
            bookmarks[index]["time"] = Value::from(destination);
            stable_sort(bookmarks);
        }
        _ => return reject("payload-invalid", "invalid action"),
    }
    EditExecOutcome::Applied {
        scene_id: scene_id.into(),
        scene_payload: scene,
    }
}

type Intent<'a> = (
    &'a str,
    i64,
    Option<i64>,
    Option<&'a Map<String, Value>>,
    bool,
);

fn parse(payload: &Value) -> Result<Intent<'_>, &'static str> {
    let object = payload.as_object().ok_or("payload must be object")?;
    if object.keys().any(|key| {
        !matches!(
            key.as_str(),
            "payloadVersion" | "action" | "time" | "toTime" | "updates" | "snapToFrame"
        )
    }) {
        return Err("unknown payload field");
    }
    if payload["payloadVersion"].as_i64() != Some(1) {
        return Err("payloadVersion must be 1");
    }
    let action = payload["action"].as_str().ok_or("action required")?;
    if !matches!(action, "toggle" | "remove" | "update" | "move") {
        return Err("invalid action");
    }
    let tick = safe_tick(payload.get("time")).ok_or("time must be safe nonnegative integer")?;
    let snap = match payload.get("snapToFrame") {
        None => false,
        Some(value) => value.as_bool().ok_or("snapToFrame must be boolean")?,
    };
    let destination = if action == "move" {
        Some(safe_tick(payload.get("toTime")).ok_or("toTime must be safe nonnegative integer")?)
    } else {
        if object.contains_key("toTime") {
            return Err("toTime forbidden");
        }
        None
    };
    let updates = if action == "update" {
        let updates = payload["updates"]
            .as_object()
            .ok_or("updates object required")?;
        for (key, value) in updates {
            match key.as_str() {
                "note" | "color" if value.is_null() || value.is_string() => {}
                "duration" if value.is_null() || safe_tick(Some(value)).is_some() => {}
                _ => return Err("invalid bookmark update field"),
            }
        }
        Some(updates)
    } else {
        if object.contains_key("updates") {
            return Err("updates forbidden");
        }
        None
    };
    Ok((action, tick, destination, updates, snap))
}

fn reject(reason: &str, detail: &str) -> EditExecOutcome {
    EditExecOutcome::Rejected(EditRejection {
        reason: reason.into(),
        detail: detail.into(),
    })
}
fn safe_tick(value: Option<&Value>) -> Option<i64> {
    let tick = value?.as_i64()?;
    (0..=MAX_SAFE_TICK).contains(&tick).then_some(tick)
}
fn valid_bookmark(value: &Value) -> bool {
    value.is_object()
        && safe_tick(value.get("time")).is_some()
        && value
            .get("note")
            .map_or(true, |v| v.is_null() || v.is_string())
        && value
            .get("color")
            .map_or(true, |v| v.is_null() || v.is_string())
        && value
            .get("duration")
            .map_or(true, |v| v.is_null() || safe_tick(Some(v)).is_some())
}
fn stable_sort(bookmarks: &mut [Value]) {
    bookmarks.sort_by_key(|bookmark| bookmark["time"].as_i64().unwrap_or_default());
}
fn frame_rate(document: &Value) -> Option<time::FrameRate> {
    let numerator = document["timeline"]["frameRateNumerator"]
        .as_u64()?
        .try_into()
        .ok()?;
    let denominator = document["timeline"]["frameRateDenominator"]
        .as_u64()?
        .try_into()
        .ok()?;
    let rate = time::FrameRate::new(numerator, denominator);
    rate.is_valid().then_some(rate)
}
fn snap_tick(tick: i64, rate: time::FrameRate) -> Option<i64> {
    time::round_to_frame(time::RoundToFrameOptions {
        time: time::MediaTime::from_ticks(tick),
        rate,
    })
    .map(|time| time.as_ticks())
    .filter(|tick| (0..=MAX_SAFE_TICK).contains(tick))
}
