//! Portable placement insertion. The old base-projection path remains in edit_exec.
use serde_json::{json, Map, Value};
const MAX: u64 = 9_007_199_254_740_991;
fn id<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("{name} must be non-empty"))
}
fn ticks(value: &Value, name: &str) -> Result<u64, String> {
    value
        .as_u64()
        .filter(|v| *v <= MAX)
        .ok_or_else(|| format!("{name} must be a nonnegative safe integer"))
}
fn span(element: &Value) -> Result<(u64, u64), String> {
    let start = ticks(&element["startTime"], "startTime")?;
    let duration = ticks(&element["duration"], "duration")?;
    let end = start
        .checked_add(duration)
        .filter(|v| *v <= MAX)
        .ok_or("element end overflows safe ticks")?;
    Ok((start, end))
}
fn portable(value: &Value) -> Result<(), String> {
    match value {
        Value::Object(object) => {
            for (key, value) in object {
                if matches!(
                    key.to_lowercase().as_str(),
                    "buffer" | "nativehandle" | "texturehandle"
                ) {
                    return Err(format!("runtime or pixel field {key} is not portable"));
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
fn track_type(kind: &str) -> Option<&'static str> {
    match kind {
        "video" | "image" | "template-clip" => Some("video"),
        "graphic" | "sticker" | "gauge" => Some("graphic"),
        "audio" => Some("audio"),
        "text" => Some("text"),
        "effect" => Some("effect"),
        _ => None,
    }
}
fn tracks(scene: &Value) -> Vec<&Value> {
    let mut result = Vec::new();
    if let Some(values) = scene["tracks"]["overlay"].as_array() {
        result.extend(values);
    }
    if let Some(main) = scene["tracks"].get("main") {
        result.push(main);
    }
    if let Some(values) = scene["tracks"]["audio"].as_array() {
        result.extend(values);
    }
    result
}
fn track_mut<'a>(scene: &'a mut Value, track_id: &str) -> Option<&'a mut Value> {
    let all = scene.get_mut("tracks")?.as_object_mut()?;
    if all.get("main").and_then(|t| t["id"].as_str()) == Some(track_id) {
        return all.get_mut("main");
    }
    let location = ["overlay", "audio"].into_iter().find_map(|key| {
        all.get(key)?
            .as_array()?
            .iter()
            .position(|t| t["id"].as_str() == Some(track_id))
            .map(|index| (key, index))
    });
    let (group, index) = location?;
    all.get_mut(group)?.as_array_mut()?.get_mut(index)
}
fn dimensions(value: &Value) -> Result<(u32, u32), String> {
    let width = value["width"]
        .as_u64()
        .filter(|v| *v > 0 && *v <= u32::MAX as u64)
        .ok_or("invalid width")?;
    let height = value["height"]
        .as_u64()
        .filter(|v| *v > 0 && *v <= u32::MAX as u64)
        .ok_or("invalid height")?;
    Ok((width as u32, height as u32))
}
fn fps(value: f64) -> Result<(u32, u32), String> {
    let rate = time::FrameRate::from_media_fps(value)?;
    Ok((rate.numerator, rate.denominator))
}

/// Resolve a new motion gauge once; authored explicit bindings are authoritative.
fn bind_motion_gauge_source(
    element: &mut Value,
    all: &[&Value],
    requested: u64,
) -> Result<(), String> {
    if !matches!(
        element["gaugeId"].as_str(),
        Some("motion-attitude" | "motion-relative")
    ) || element.get("sourceElementId").is_some()
    {
        return Ok(());
    }
    let mut anchor: Option<(&Value, u64)> = None;
    for track in all {
        if track["type"].as_str() != Some("video") || track["hidden"].as_bool() == Some(true) {
            continue;
        }
        for video in track["elements"]
            .as_array()
            .ok_or("elements must be array")?
        {
            if video["type"].as_str() != Some("video") || video["hidden"].as_bool() == Some(true) {
                continue;
            }
            let (start, end) = span(video)?;
            if requested >= start
                && requested < end
                && anchor.is_none_or(|(_, previous)| start > previous)
            {
                anchor = Some((video, start));
            }
        }
    }
    if let Some((video, _)) = anchor {
        element["sourceElementId"] = json!(id(&video["id"], "source element id")?);
        element["mediaId"] = json!(id(&video["mediaId"], "source mediaId")?);
    }
    Ok(())
}

pub(crate) fn apply(
    document: &Value,
    scene: &Value,
    payload: &Value,
) -> Result<(Value, Value), String> {
    let projection = payload["element"]
        .as_object()
        .ok_or("element projection must be object")?;
    let raw = payload["elementData"]
        .as_object()
        .ok_or("placement requires elementData")?;
    if projection.iter().any(|(key, value)| {
        raw.get(key).is_none_or(|actual| {
            crate::payload::canonical_json_string(actual)
                != crate::payload::canonical_json_string(value)
        })
    }) {
        return Err("elementData does not match projection".into());
    }
    let placement = payload["placement"]
        .as_object()
        .ok_or("placement must be object")?;
    if payload.get("beforeElementId").is_some() || payload.get("trackId").is_some() {
        return Err("placement intent does not accept legacy trackId or beforeElementId".into());
    }
    let mode = id(&payload["placement"]["mode"], "placement mode")?;
    if (mode == "explicit"
        && placement
            .keys()
            .any(|k| !matches!(k.as_str(), "mode" | "trackId")))
        || (mode == "auto"
            && placement.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "mode" | "newTrackId" | "trackType" | "insertIndex"
                )
            }))
    {
        return Err("unknown placement field".into());
    }
    let mut element = Value::Object(raw.clone());
    crate::payload::assert_no_pixel_payload(&element).map_err(|error| error.to_string())?;
    portable(&element)?;
    let element_id = id(&element["id"], "element id")?.to_owned();
    let kind = id(&element["type"], "element type")?.to_owned();
    let required = track_type(&kind).ok_or("unknown element type")?;
    let (requested, end) = span(&element)?;
    if requested == end {
        return Err("duration must be positive".into());
    }
    ticks(&element["trimStart"], "trimStart")?;
    ticks(&element["trimEnd"], "trimEnd")?;
    if !element.get("name").is_none_or(Value::is_string) {
        return Err("element name must be a string".into());
    }
    if element.get("name").is_none() {
        element["name"] = json!("");
    }
    let params = element["params"]
        .as_object()
        .ok_or("params must be object")?;
    if params
        .values()
        .any(|v| !(v.is_string() || v.is_boolean() || v.is_number()))
    {
        return Err("params must contain scalar values".into());
    }
    match kind.as_str() {
        "video" | "image" => {
            id(&element["mediaId"], "mediaId")?;
        }
        "audio" => match element["sourceType"].as_str() {
            Some("upload") => {
                id(&element["mediaId"], "mediaId")?;
            }
            Some("library") => {
                id(&element["sourceUrl"], "sourceUrl")?;
            }
            _ => return Err("audio sourceType must be upload or library".into()),
        },
        "text" => {
            id(&element["params"]["content"], "text content")?;
        }
        "graphic" => {
            id(&element["definitionId"], "definitionId")?;
        }
        "sticker" => {
            id(&element["stickerId"], "stickerId")?;
        }
        "gauge" => {
            id(&element["gaugeId"], "gaugeId")?;
        }
        "effect" => {
            id(&element["effectType"], "effectType")?;
        }
        "template-clip" => {
            if !element["templateScene"].is_object() {
                return Err("templateScene must be object".into());
            }
        }
        _ => {}
    }
    if let Some(duration) = element.get("sourceDuration") {
        ticks(duration, "sourceDuration")?;
    }
    if !scene["tracks"].is_object() || !scene["tracks"]["main"].is_object() {
        return Err("scene main track missing".into());
    }
    for group in ["overlay", "audio"] {
        if !scene["tracks"][group].is_array() {
            return Err(format!("{group} tracks must be array"));
        }
    }
    let all = tracks(scene);
    let mut track_ids = std::collections::HashSet::new();
    let mut element_ids = std::collections::HashSet::new();
    let mut count = 0;
    for track in &all {
        let tid = id(&track["id"], "track id")?;
        if !track_ids.insert(tid) {
            return Err("duplicate track id".into());
        }
        for entry in track["elements"]
            .as_array()
            .ok_or("elements must be array")?
        {
            let eid = id(&entry["id"], "element id")?;
            if !element_ids.insert(eid) {
                return Err("duplicate scene element id".into());
            }
            if eid == element_id {
                return Err("insert element id already exists".into());
            }
            span(entry)?;
            count += 1;
        }
    }
    if kind == "gauge" {
        bind_motion_gauge_source(&mut element, &all, requested)?;
    }
    let target_id = match mode {
        "explicit" => {
            let target = id(&payload["placement"]["trackId"], "trackId")?;
            let track = all
                .iter()
                .find(|t| t["id"].as_str() == Some(target))
                .ok_or("explicit target track missing")?;
            if track["type"].as_str() != Some(required) {
                return Err("element incompatible with target track".into());
            }
            Some(target.to_owned())
        }
        "auto" => {
            let new_id = id(&payload["placement"]["newTrackId"], "newTrackId")?;
            if track_ids.contains(new_id) {
                return Err("new track id already exists".into());
            }
            if let Some(kind) = payload["placement"].get("trackType") {
                if kind.as_str() != Some(required) {
                    return Err("placement trackType is incompatible".into());
                }
            }
            let mut found = None;
            for track in &all {
                if track["type"].as_str() != Some(required) {
                    continue;
                }
                let mut overlaps = false;
                for entry in track["elements"].as_array().ok_or("elements missing")? {
                    let (s, e) = span(entry)?;
                    if requested < e && end > s {
                        overlaps = true;
                        break;
                    }
                }
                if !overlaps {
                    found = track["id"].as_str().map(str::to_owned);
                    break;
                }
            }
            found
        }
        _ => return Err("placement mode must be explicit or auto".into()),
    };
    let mut draft = scene.clone();
    let target = if let Some(target) = target_id {
        if draft["tracks"]["main"]["id"].as_str() == Some(&target) {
            let earliest = draft["tracks"]["main"]["elements"]
                .as_array()
                .and_then(|v| v.iter().filter_map(|e| e["startTime"].as_u64()).min());
            if earliest.is_none_or(|earliest| requested <= earliest) {
                element["startTime"] = json!(0);
            }
        }
        target
    } else {
        let target = id(&payload["placement"]["newTrackId"], "newTrackId")?.to_owned();
        let overlay_len = draft["tracks"]["overlay"]
            .as_array()
            .ok_or("overlay missing")?
            .len();
        let index = match payload["placement"].get("insertIndex") {
            Some(index) => ticks(index, "insertIndex")?,
            None => {
                if required == "audio" {
                    overlay_len as u64 + 1
                } else {
                    0
                }
            }
        };
        let group = if required == "audio" {
            "audio"
        } else {
            "overlay"
        };
        let list = draft["tracks"][group]
            .as_array_mut()
            .ok_or("track group missing")?;
        let offset = if required == "audio" {
            index.saturating_sub(overlay_len as u64 + 1)
        } else {
            index
        };
        let label = match required {
            "video" => "Video track",
            "audio" => "Audio track",
            "text" => "Text track",
            "graphic" => "Graphic track",
            _ => "Effect track",
        };
        let mut track = json!({"id":target,"name":label,"type":required,"elements":[]});
        if required == "video" || required == "audio" {
            track["muted"] = json!(false);
        }
        if required != "audio" {
            track["hidden"] = json!(false);
        }
        list.insert((offset.min(list.len() as u64)) as usize, track);
        target
    };
    if let Some(defaults) = payload.get("insertionDefaults") {
        let defaults = defaults
            .as_object()
            .ok_or("insertionDefaults must be object")?;
        if defaults
            .keys()
            .any(|k| !matches!(k.as_str(), "params" | "canvasSize"))
        {
            return Err("unknown insertion default".into());
        }
        if let Some(params) = defaults.get("params") {
            let params = params.as_object().ok_or("default params must be object")?;
            if params
                .values()
                .any(|v| !(v.is_string() || v.is_boolean() || v.is_number()))
            {
                return Err("invalid default param".into());
            }
            if kind == "video" {
                let mut merged = params.clone();
                merged.extend(
                    element["params"]
                        .as_object()
                        .ok_or("params missing")?
                        .clone(),
                );
                element["params"] = Value::Object(merged);
            }
        }
        if let Some(canvas) = defaults.get("canvasSize") {
            dimensions(canvas)?;
        }
    }
    let list = track_mut(&mut draft, &target)
        .and_then(|t| t["elements"].as_array_mut())
        .ok_or("target elements missing")?;
    list.push(element);
    let mut settings = Map::new();
    let metadata = payload.get("mediaMetadata");
    if let Some(media) = metadata {
        let object = media.as_object().ok_or("mediaMetadata must be object")?;
        if object
            .keys()
            .any(|k| !matches!(k.as_str(), "width" | "height" | "fps"))
        {
            return Err("unknown media metadata".into());
        }
        for key in ["width", "height"] {
            if let Some(v) = object.get(key) {
                if !v.as_u64().is_some_and(|v| v > 0 && v <= u32::MAX as u64) {
                    return Err("invalid media dimension".into());
                }
            }
        }
        if let Some(value) = object.get("fps") {
            fps(value.as_f64().ok_or("invalid FPS")?)?;
        }
    }
    if count == 0 && matches!(kind.as_str(), "video" | "image") {
        let canvas = payload["insertionDefaults"]
            .get("canvasSize")
            .or_else(|| metadata.filter(|m| m.get("width").is_some() && m.get("height").is_some()));
        if let Some(canvas) = canvas {
            let (width, height) = dimensions(canvas)?;
            let mut render=document.get("renderSettings").filter(|v|v.is_object()).cloned().unwrap_or_else(||json!({"width":1920,"height":1080,"background":{"type":"color","color":"#000000"}}));
            render["width"] = json!(width);
            render["height"] = json!(height);
            if render.get("originalCanvasSize").is_none_or(Value::is_null) {
                render["originalCanvasSize"] = json!({"width":width,"height":height});
            }
            if document.get("renderSettings") != Some(&render) {
                settings.insert("renderSettings".into(), render);
            }
        }
        if kind == "video" {
            if let Some(value) = metadata.and_then(|m| m.get("fps")) {
                let (n, d) = fps(value.as_f64().ok_or("invalid FPS")?)?;
                if document["timeline"]["frameRateNumerator"] != json!(n) {
                    settings.insert("frameRateNumerator".into(), json!(n));
                }
                if document["timeline"]["frameRateDenominator"] != json!(d) {
                    settings.insert("frameRateDenominator".into(), json!(d));
                }
            }
        }
    }
    Ok((draft, Value::Object(settings)))
}
