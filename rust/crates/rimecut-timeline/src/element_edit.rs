use serde_json::{Map, Value};

const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;
const TICKS_PER_SECOND: f64 = 120_000.0;

fn non_empty<'a>(value: &'a Value, field: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{field} must be a non-empty string"))
}

fn tick(value: &Value, field: &str) -> Result<i64, String> {
    let number = value
        .as_i64()
        .ok_or_else(|| format!("{field} must be a non-negative safe integer"))?;
    if number < 0 || number > MAX_SAFE_TICK {
        return Err(format!("{field} must be a non-negative safe integer"));
    }
    Ok(number)
}

fn strict_fields(value: &Map<String, Value>, allowed: &[&str]) -> bool {
    value.keys().all(|key| allowed.contains(&key.as_str()))
}

fn phase(value: &Value, entrance: bool) -> Result<(), String> {
    let object = value
        .as_object()
        .ok_or("text animation phase must be an object")?;
    if !strict_fields(object, &["type", "duration", "stagger", "unit", "easing"]) {
        return Err("text animation phase contains unknown fields".into());
    }
    let type_name = non_empty(object.get("type").unwrap_or(&Value::Null), "type")?;
    let allowed = if entrance {
        &[
            "typewriter",
            "fade-per-char",
            "bounce-in",
            "slide-up",
            "wave",
        ][..]
    } else {
        &["fade-out", "dissolve", "slide-down"][..]
    };
    if !allowed.contains(&type_name) {
        return Err("invalid text animation phase type".into());
    }
    tick(object.get("duration").unwrap_or(&Value::Null), "duration")?;
    tick(object.get("stagger").unwrap_or(&Value::Null), "stagger")?;
    let unit = non_empty(object.get("unit").unwrap_or(&Value::Null), "unit")?;
    if !["character", "word", "line"].contains(&unit) {
        return Err("invalid text animation unit".into());
    }
    let easing = object
        .get("easing")
        .and_then(Value::as_array)
        .ok_or("text animation easing must be a four-number array")?;
    if easing.len() != 4
        || easing
            .iter()
            .any(|value| !value.as_f64().is_some_and(|number| number.is_finite()))
    {
        return Err("text animation easing must contain four finite numbers".into());
    }
    let x1 = easing[0]
        .as_f64()
        .ok_or("text animation easing x1 must be finite")?;
    let x2 = easing[2]
        .as_f64()
        .ok_or("text animation easing x2 must be finite")?;
    if !(0.0..=1.0).contains(&x1) || !(0.0..=1.0).contains(&x2) {
        return Err("text animation easing x controls must be normalized".into());
    }
    Ok(())
}

pub fn validate_element_edit_payload(payload: &Value) -> Result<(), String> {
    let object = payload
        .as_object()
        .ok_or("element edit payload must be an object")?;
    if !strict_fields(
        object,
        &[
            "payloadVersion",
            "sourceTrackId",
            "elementId",
            "action",
            "mediaId",
            "mediaType",
            "trimStart",
            "trimEnd",
            "name",
            "targetElementId",
            "override",
            "config",
            "slot",
            "value",
            "unitSystem",
            "startTime",
            "duration",
        ],
    ) {
        return Err("element edit payload contains unknown fields".into());
    }
    if object.get("payloadVersion").and_then(Value::as_i64) != Some(1) {
        return Err("payloadVersion must be exactly 1".into());
    }
    non_empty(
        object.get("sourceTrackId").unwrap_or(&Value::Null),
        "sourceTrackId",
    )?;
    non_empty(object.get("elementId").unwrap_or(&Value::Null), "elementId")?;
    match non_empty(object.get("action").unwrap_or(&Value::Null), "action")? {
        "replace-media" => {
            non_empty(object.get("mediaId").unwrap_or(&Value::Null), "mediaId")?;
            let media_type =
                non_empty(object.get("mediaType").unwrap_or(&Value::Null), "mediaType")?;
            if !["video", "image", "audio"].contains(&media_type) {
                return Err("invalid mediaType".into());
            }
            let start = tick(object.get("trimStart").unwrap_or(&Value::Null), "trimStart")?;
            let end = tick(object.get("trimEnd").unwrap_or(&Value::Null), "trimEnd")?;
            if start.checked_add(end).is_none() {
                return Err("trim bounds overflow".into());
            }
            if let Some(name) = object.get("name") {
                non_empty(name, "name")?;
            }
            if !strict_fields(
                object,
                &[
                    "payloadVersion",
                    "sourceTrackId",
                    "elementId",
                    "action",
                    "mediaId",
                    "mediaType",
                    "trimStart",
                    "trimEnd",
                    "name",
                ],
            ) {
                return Err("replace-media contains fields for another action".into());
            }
        }
        "set-template-override" => {
            non_empty(
                object.get("targetElementId").unwrap_or(&Value::Null),
                "targetElementId",
            )?;
            let override_value = object.get("override").ok_or("override is required")?;
            if !override_value.is_null() {
                let value = override_value
                    .as_object()
                    .ok_or("override must be an object or null")?;
                let kind = non_empty(value.get("kind").unwrap_or(&Value::Null), "override.kind")?;
                match kind {
                    "text" => {
                        if !strict_fields(value, &["kind", "value"])
                            || !value.get("value").is_some_and(Value::is_string)
                        {
                            return Err("invalid text override".into());
                        }
                    }
                    "media" => {
                        if !strict_fields(value, &["kind", "mediaId", "trimStart"]) {
                            return Err("invalid media override fields".into());
                        }
                        non_empty(
                            value.get("mediaId").unwrap_or(&Value::Null),
                            "override.mediaId",
                        )?;
                        tick(
                            value.get("trimStart").unwrap_or(&Value::Null),
                            "override.trimStart",
                        )?;
                    }
                    _ => return Err("invalid override kind".into()),
                }
            }
            if !strict_fields(
                object,
                &[
                    "payloadVersion",
                    "sourceTrackId",
                    "elementId",
                    "action",
                    "targetElementId",
                    "override",
                ],
            ) {
                return Err("set-template-override contains fields for another action".into());
            }
        }
        "set-text-animation" => {
            let config = object.get("config").ok_or("config is required")?;
            if !config.is_null() {
                let config = config
                    .as_object()
                    .ok_or("text animation config must be object or null")?;
                if config.is_empty() || !strict_fields(config, &["entrance", "exit"]) {
                    return Err(
                        "text animation config must contain entrance and/or exit only".into(),
                    );
                }
                if let Some(value) = config.get("entrance") {
                    phase(value, true)?;
                }
                if let Some(value) = config.get("exit") {
                    phase(value, false)?;
                }
            }
            if !strict_fields(
                object,
                &[
                    "payloadVersion",
                    "sourceTrackId",
                    "elementId",
                    "action",
                    "config",
                ],
            ) {
                return Err("set-text-animation contains fields for another action".into());
            }
        }
        "set-name" => {
            non_empty(object.get("name").unwrap_or(&Value::Null), "name")?;
            if !strict_fields(
                object,
                &[
                    "payloadVersion",
                    "sourceTrackId",
                    "elementId",
                    "action",
                    "name",
                ],
            ) {
                return Err("set-name contains fields for another action".into());
            }
        }
        "set-timing" => {
            let fields = ["startTime", "duration", "trimStart", "trimEnd"];
            if !fields.iter().any(|field| object.contains_key(*field)) {
                return Err("set-timing requires a timing field".into());
            }
            for field in fields {
                if let Some(value) = object.get(field) {
                    tick(value, field)?;
                }
            }
            if !strict_fields(
                object,
                &[
                    "payloadVersion",
                    "sourceTrackId",
                    "elementId",
                    "action",
                    "startTime",
                    "duration",
                    "trimStart",
                    "trimEnd",
                ],
            ) {
                return Err("set-timing contains fields for another action".into());
            }
        }
        "set-gauge-binding" => {
            non_empty(object.get("slot").unwrap_or(&Value::Null), "slot")?;
            non_empty(object.get("value").unwrap_or(&Value::Null), "value")?;
            if !strict_fields(
                object,
                &[
                    "payloadVersion",
                    "sourceTrackId",
                    "elementId",
                    "action",
                    "slot",
                    "value",
                ],
            ) {
                return Err("set-gauge-binding contains fields for another action".into());
            }
        }
        "set-gauge-unit-system" => {
            let unit = non_empty(
                object.get("unitSystem").unwrap_or(&Value::Null),
                "unitSystem",
            )?;
            if !["metric", "imperial"].contains(&unit) {
                return Err("unitSystem must be metric or imperial".into());
            }
            if !strict_fields(
                object,
                &[
                    "payloadVersion",
                    "sourceTrackId",
                    "elementId",
                    "action",
                    "unitSystem",
                ],
            ) {
                return Err("set-gauge-unit-system contains fields for another action".into());
            }
        }
        _ => return Err("invalid element edit action".into()),
    }
    Ok(())
}

fn media_kind<'a>(
    document: &'a Value,
    media_id: &str,
) -> Result<(&'a str, Option<i64>, Option<&'a str>), String> {
    let media = document
        .get("media")
        .and_then(Value::as_array)
        .ok_or("document media table missing")?;
    let entry = media
        .iter()
        .find(|entry| entry.get("mediaId").and_then(Value::as_str) == Some(media_id))
        .ok_or("mediaId is not present in document media")?;
    let metadata = entry
        .get("metadata")
        .and_then(Value::as_object)
        .ok_or("media metadata missing")?;
    let kind = metadata
        .get("kind")
        .or_else(|| metadata.get("type"))
        .and_then(Value::as_str)
        .ok_or("media metadata type missing")?;
    let duration = metadata
        .get("duration")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|duration| {
            let ticks = (duration * TICKS_PER_SECOND).round();
            if !ticks.is_finite() || ticks < 0.0 || ticks > MAX_SAFE_TICK as f64 {
                None
            } else {
                Some(ticks as i64)
            }
        })
        .flatten();
    if metadata.get("duration").is_some() && duration.is_none() {
        return Err("media duration is outside safe tick range".into());
    }
    Ok((kind, duration, metadata.get("name").and_then(Value::as_str)))
}

fn nested_elements<'a>(scene: &'a Value, target_id: &str) -> Vec<&'a Value> {
    let Some(tracks) = scene.get("tracks").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut result = Vec::new();
    for value in tracks.values() {
        let candidates: Vec<&Value> = match value {
            Value::Object(_) => vec![value],
            Value::Array(items) => items.iter().collect(),
            _ => Vec::new(),
        };
        for track in candidates {
            if let Some(elements) = track.get("elements").and_then(Value::as_array) {
                result.extend(elements.iter().filter(|element| {
                    element.get("id").and_then(Value::as_str) == Some(target_id)
                }));
            }
        }
    }
    result
}

fn declared_target(meta: &Value, field: &str, target_id: &str) -> Option<Value> {
    meta.get(field)?
        .as_array()?
        .iter()
        .find(|entry| entry.get("elementId").and_then(Value::as_str) == Some(target_id))
        .cloned()
}

pub fn apply_raw_element_edit(
    target: &Value,
    payload: &Value,
    document: &Value,
) -> Result<Value, String> {
    validate_element_edit_payload(payload)?;
    let mut output = target.clone();
    let action = non_empty(payload.get("action").unwrap_or(&Value::Null), "action")?;
    match action {
        "replace-media" => {
            let element_type =
                non_empty(target.get("type").unwrap_or(&Value::Null), "element type")?;
            let media_id = non_empty(payload.get("mediaId").unwrap_or(&Value::Null), "mediaId")?;
            let media_type = non_empty(
                payload.get("mediaType").unwrap_or(&Value::Null),
                "mediaType",
            )?;
            let (kind, source_duration, metadata_name) = media_kind(document, media_id)?;
            if kind != media_type {
                return Err("mediaType does not match canonical media metadata".into());
            }
            let compatible = match element_type {
                "video" => kind == "video" || kind == "image",
                "image" => kind == "image",
                "audio" => kind == "audio",
                _ => false,
            };
            if !compatible {
                return Err("media is incompatible with element type".into());
            }
            let trim_start = tick(
                payload.get("trimStart").unwrap_or(&Value::Null),
                "trimStart",
            )?;
            let trim_end = tick(payload.get("trimEnd").unwrap_or(&Value::Null), "trimEnd")?;
            if let Some(source_duration) = source_duration {
                let playable = source_duration
                    .checked_sub(trim_start)
                    .and_then(|value| value.checked_sub(trim_end))
                    .ok_or("trim bounds exceed source duration")?;
                let duration = tick(
                    target.get("duration").unwrap_or(&Value::Null),
                    "element duration",
                )?;
                let old_trim_start = tick(
                    target.get("trimStart").unwrap_or(&Value::Null),
                    "existing trimStart",
                )?;
                let required = if target.get("retime").is_some() {
                    let mapping = crate::retime_domain::compile_raw_retime(target.get("retime"))
                        .map_err(|error| error.to_string())?;
                    let source_end =
                        mapping.clip_to_source(duration as f64, old_trim_start as f64, 1.0);
                    if !source_end.is_finite() || source_end < old_trim_start as f64 {
                        return Err("retime source mapping is invalid".into());
                    }
                    source_end.ceil() as i64 - old_trim_start
                } else {
                    duration
                };
                if required > playable {
                    return Err("media source is shorter than the element span".into());
                }
                output["sourceDuration"] = Value::from(source_duration);
            } else {
                output
                    .as_object_mut()
                    .ok_or("element must be an object")?
                    .remove("sourceDuration");
            }
            output["mediaId"] = Value::String(media_id.into());
            output["trimStart"] = Value::from(trim_start);
            output["trimEnd"] = Value::from(trim_end);
            if let Some(name) = payload
                .get("name")
                .and_then(Value::as_str)
                .or(metadata_name)
            {
                output["name"] = Value::String(name.into());
            }
        }
        "set-template-override" => {
            if target.get("type").and_then(Value::as_str) != Some("template-clip") {
                return Err("template override requires a template-clip element".into());
            }
            let meta = target
                .get("templateMeta")
                .ok_or("template metadata missing")?;
            let template_scene = target
                .get("templateScene")
                .ok_or("template scene missing")?;
            let target_id = non_empty(
                payload.get("targetElementId").unwrap_or(&Value::Null),
                "targetElementId",
            )?;
            let override_value = payload.get("override").ok_or("override is required")?;
            let text_declaration = declared_target(meta, "editableTexts", target_id);
            let media_declaration = declared_target(meta, "replaceableMedia", target_id);
            let nested_matches = nested_elements(template_scene, target_id);
            if nested_matches.len() != 1 {
                return Err(if nested_matches.is_empty() {
                    "template target is missing"
                } else {
                    "template target is ambiguous"
                }
                .into());
            }
            let nested = nested_matches[0];
            let object = output.as_object_mut().ok_or("element must be an object")?;
            if override_value.is_null() {
                if text_declaration.is_some() {
                    if let Some(overrides) = object
                        .get_mut("textOverrides")
                        .and_then(Value::as_object_mut)
                    {
                        overrides.remove(target_id);
                    }
                } else if media_declaration.is_some() {
                    if let Some(overrides) = object
                        .get_mut("mediaOverrides")
                        .and_then(Value::as_object_mut)
                    {
                        overrides.remove(target_id);
                    }
                    if let Some(overrides) = object
                        .get_mut("mediaTrimStartOverrides")
                        .and_then(Value::as_object_mut)
                    {
                        overrides.remove(target_id);
                    }
                } else {
                    return Err("template target is not declared".into());
                }
            } else if override_value.get("kind").and_then(Value::as_str) == Some("text") {
                if text_declaration.is_none()
                    || nested.get("type").and_then(Value::as_str) != Some("text")
                {
                    return Err("template text target is invalid".into());
                }
                let value = override_value
                    .get("value")
                    .cloned()
                    .ok_or("text override value missing")?;
                let overrides = object
                    .entry("textOverrides")
                    .or_insert_with(|| Value::Object(Map::new()))
                    .as_object_mut()
                    .ok_or("textOverrides must be an object")?;
                overrides.insert(target_id.into(), value);
            } else {
                let declaration =
                    media_declaration.ok_or("template media target is not declared")?;
                let nested_type = non_empty(
                    nested.get("type").unwrap_or(&Value::Null),
                    "template media target type",
                )?;
                let declared_type = non_empty(
                    declaration.get("type").unwrap_or(&Value::Null),
                    "template media declaration type",
                )?;
                let media_id = non_empty(
                    override_value.get("mediaId").unwrap_or(&Value::Null),
                    "override.mediaId",
                )?;
                let (kind, source_duration, _) = media_kind(document, media_id)?;
                let compatible = (nested_type == "video"
                    && declared_type == "video"
                    && (kind == "video" || kind == "image"))
                    || (nested_type == "image" && declared_type == "image" && kind == "image");
                if !compatible {
                    return Err("template media type is incompatible".into());
                }
                let trim_start = tick(
                    override_value.get("trimStart").unwrap_or(&Value::Null),
                    "override.trimStart",
                )?;
                if let Some(source_duration) = source_duration {
                    let required = tick(
                        nested.get("duration").unwrap_or(&Value::Null),
                        "template target duration",
                    )?;
                    if trim_start > source_duration || required > source_duration - trim_start {
                        return Err("template media source is shorter than target span".into());
                    }
                }
                let overrides = object
                    .entry("mediaOverrides")
                    .or_insert_with(|| Value::Object(Map::new()))
                    .as_object_mut()
                    .ok_or("mediaOverrides must be an object")?;
                overrides.insert(target_id.into(), Value::String(media_id.into()));
                let trims = object
                    .entry("mediaTrimStartOverrides")
                    .or_insert_with(|| Value::Object(Map::new()))
                    .as_object_mut()
                    .ok_or("mediaTrimStartOverrides must be an object")?;
                trims.insert(target_id.into(), Value::from(trim_start));
            }
        }
        "set-name" => {
            output["name"] = payload.get("name").cloned().ok_or("name is required")?;
        }
        "set-text-animation" => {
            if target.get("type").and_then(Value::as_str) != Some("text") {
                return Err("text animation requires a text element".into());
            }
            if payload.get("config").is_some_and(Value::is_null) {
                output
                    .as_object_mut()
                    .ok_or("element must be an object")?
                    .remove("textAnimation");
            } else {
                output["textAnimation"] =
                    payload.get("config").cloned().ok_or("config is required")?;
            }
        }
        "set-gauge-binding" => {
            if target.get("type").and_then(Value::as_str) != Some("gauge") {
                return Err("gauge binding requires a gauge element".into());
            }
            let slot = non_empty(payload.get("slot").unwrap_or(&Value::Null), "slot")?;
            let value = non_empty(payload.get("value").unwrap_or(&Value::Null), "value")?;
            let bindings = output
                .as_object_mut()
                .ok_or("element must be an object")?
                .entry("bindings")
                .or_insert_with(|| Value::Object(Map::new()))
                .as_object_mut()
                .ok_or("gauge bindings must be an object")?;
            bindings.insert(slot.into(), Value::String(value.into()));
        }
        "set-gauge-unit-system" => {
            if target.get("type").and_then(Value::as_str) != Some("gauge") {
                return Err("gauge unit system requires a gauge element".into());
            }
            let unit = non_empty(
                payload.get("unitSystem").unwrap_or(&Value::Null),
                "unitSystem",
            )?;
            if !["metric", "imperial"].contains(&unit) {
                return Err("unitSystem must be metric or imperial".into());
            }
            output["unitSystem"] = Value::String(unit.into());
        }
        "set-timing" => {
            output = crate::resize_domain::apply_timing_patch(
                target,
                payload,
                &format!(
                    "timing:{}",
                    payload["elementId"].as_str().unwrap_or_default()
                ),
            )?;
        }
        _ => return Err("unsupported element action".into()),
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn document() -> Value {
        json!({"media":[{"mediaId":"new-video","metadata":{"type":"video","duration":2.0,"name":"Canonical"}},{"mediaId":"new-image","metadata":{"type":"image"}}]})
    }

    #[test]
    fn replacement_uses_canonical_duration_and_preserves_extensions() {
        let element = json!({"id":"clip","type":"video","duration":100000,"trimStart":0,"trimEnd":0,"mediaId":"old","animations":{"keep":true},"retime":{"rate":1},"movements":[{"id":"move"}],"opaque":{"future":[1,true]}});
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"clip","action":"replace-media","mediaId":"new-video","mediaType":"video","trimStart":12000,"trimEnd":0});
        let next =
            apply_raw_element_edit(&element, &payload, &document()).expect("replacement applies");
        assert_eq!(next["sourceDuration"], 240000);
        assert_eq!(next["name"], "Canonical");
        assert_eq!(next["animations"], element["animations"]);
        assert_eq!(next["retime"], element["retime"]);
        assert_eq!(next["movements"], element["movements"]);
        assert_eq!(next["opaque"], element["opaque"]);
    }

    #[test]
    fn template_clear_only_removes_declared_override_entries() {
        let element = json!({"id":"clip","type":"template-clip","templateMeta":{"editableTexts":[{"elementId":"txt"}],"replaceableMedia":[{"elementId":"img","type":"image"}]},"templateScene":{"tracks":{"main":{"elements":[{"id":"txt","type":"text","duration":100},{"id":"img","type":"image","duration":100}]}}},"textOverrides":{"txt":"new","other":"keep"},"mediaOverrides":{"img":"new-image","other":"keep"},"mediaTrimStartOverrides":{"img":2,"other":3},"opaque":{"keep":true}});
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"clip","action":"set-template-override","targetElementId":"txt","override":null});
        let next = apply_raw_element_edit(&element, &payload, &document()).expect("clear applies");
        assert!(next["textOverrides"].get("txt").is_none());
        assert_eq!(next["textOverrides"]["other"], "keep");
        assert_eq!(next["mediaOverrides"], element["mediaOverrides"]);
        assert_eq!(next["opaque"], element["opaque"]);
    }

    #[test]
    fn invalid_text_animation_shape_is_rejected() {
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"text","action":"set-text-animation","config":{"entrance":{"type":"wave","duration":1,"stagger":0,"unit":"character","easing":[0,0,1,1],"future":true}}});
        assert!(validate_element_edit_payload(&payload).is_err());
    }
    #[test]
    fn set_name_preserves_raw_element_fields_and_rejects_empty_names() {
        let element = json!({"id":"clip","type":"text","name":"Old","params":{"keep":true},"opaque":{"future":[1,true]}});
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"clip","action":"set-name","name":"New title"});
        let next = apply_raw_element_edit(&element, &payload, &document()).expect("rename applies");
        assert_eq!(next["name"], "New title");
        assert_eq!(next["params"], element["params"]);
        assert_eq!(next["opaque"], element["opaque"]);
        let invalid = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"clip","action":"set-name","name":""});
        assert!(apply_raw_element_edit(&element, &invalid, &document()).is_err());
    }
    #[test]
    fn gauge_binding_merges_slots_and_preserves_unknown_data() {
        let element = json!({"id":"g","type":"gauge","bindings":{"value":"speed","pan":"view-pan"},"unitSystem":"metric","future":{"keep":true}});
        let payload = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"g","action":"set-gauge-binding","slot":"value","value":"heading"});
        let next =
            apply_raw_element_edit(&element, &payload, &document()).expect("gauge binding applies");
        assert_eq!(
            next["bindings"],
            json!({"value":"heading","pan":"view-pan"})
        );
        assert_eq!(next["future"], element["future"]);
    }

    #[test]
    fn gauge_actions_reject_wrong_type_and_invalid_unit() {
        let text = json!({"id":"t","type":"text"});
        let binding = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"t","action":"set-gauge-binding","slot":"value","value":"speed"});
        assert!(apply_raw_element_edit(&text, &binding, &document()).is_err());
        let gauge = json!({"id":"g","type":"gauge","bindings":{}});
        let invalid = json!({"payloadVersion":1,"sourceTrackId":"track","elementId":"g","action":"set-gauge-unit-system","unitSystem":"kelvin"});
        assert!(validate_element_edit_payload(&invalid).is_err());
        assert!(apply_raw_element_edit(&gauge, &invalid, &document()).is_err());
    }
}
