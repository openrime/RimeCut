//! Canonical, lossless transition intents. Registry defaults and stable IDs are host inputs;
//! this owner never changes clip timing, selection, animation channels, or history.
use crate::edit_exec::{EditExecOutcome, EditRejection};
use crate::payload::RawScene;
use serde_json::{json, Value};

const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;
const MIN_DURATION: i64 = 12_000;
type Location = (&'static str, usize);

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}
fn fields(value: &Value, allowed: &[&str]) -> Result<(), &'static str> {
    let object = value.as_object().ok_or("expected an object")?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("unknown or forbidden action field");
    }
    Ok(())
}
fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.is_finite() && number.fract() == 0.0 && number.abs() <= MAX_SAFE_TICK as f64)
        .then_some(number as i64)
}
fn proposal(value: &Value) -> Result<f64, &'static str> {
    value
        .as_f64()
        .filter(|v| v.is_finite() && v.abs() <= MAX_SAFE_TICK as f64)
        .ok_or("duration must be finite within safe tick magnitude")
}
fn positive_ticks(value: &Value) -> Result<i64, &'static str> {
    safe_integer(value)
        .filter(|v| *v > 0)
        .ok_or("duration must be positive safe integer ticks")
}
fn portable(value: &Value) -> Result<(), &'static str> {
    crate::payload::assert_no_pixel_payload(value).map_err(|_| "pixel payload is not portable")?;
    fn visit(value: &Value) -> Result<(), &'static str> {
        match value {
            Value::Object(object) => {
                for (key, child) in object {
                    if ["buffer", "nativeHandle", "textureHandle"]
                        .iter()
                        .any(|name| key.eq_ignore_ascii_case(name))
                    {
                        return Err("runtime fields are not portable");
                    }
                    visit(child)?;
                }
            }
            Value::Array(values) => {
                for child in values {
                    visit(child)?;
                }
            }
            Value::Number(number) if !number.as_f64().is_some_and(f64::is_finite) => {
                return Err("numbers must be finite")
            }
            _ => {}
        }
        Ok(())
    }
    visit(value)
}
fn params(value: &Value) -> Result<(), &'static str> {
    value.as_object().ok_or("params must be an object")?;
    portable(value)
}
fn validate_target(value: &Value) -> Result<(), &'static str> {
    match value["mode"].as_str() {
        Some("exact") => {
            fields(value, &["mode", "sourceTrackId", "transitionId"])?;
            nonempty(&value["sourceTrackId"]).ok_or("sourceTrackId must be nonempty")?;
            nonempty(&value["transitionId"]).ok_or("transitionId must be nonempty")?;
        }
        Some("first-match") => {
            fields(value, &["mode", "query"])?;
            nonempty(&value["query"]).ok_or("query must be nonempty")?;
        }
        _ => return Err("unknown transition target mode"),
    }
    Ok(())
}

/// The shared strict wire boundary, also used by typed headless protocol decoding.
pub fn validate_payload(payload: &Value) -> Result<(), &'static str> {
    let allowed: &[&str] = match payload["action"].as_str() {
        Some("add") => &[
            "payloadVersion",
            "action",
            "sourceTrackId",
            "elementAId",
            "elementBId",
            "transitionId",
            "type",
            "params",
            "duration",
        ],
        Some("apply") => &[
            "payloadVersion",
            "action",
            "transitionId",
            "type",
            "params",
            "duration",
            "selection",
            "playheadTime",
            "existingPolicy",
        ],
        Some("change-type") => &["payloadVersion", "action", "target", "type", "params"],
        Some("set-duration") => &["payloadVersion", "action", "target", "duration", "policy"],
        Some("set-params") => &["payloadVersion", "action", "target", "params"],
        Some("remove") => &["payloadVersion", "action", "target"],
        _ => return Err("unknown transition action"),
    };
    fields(payload, allowed)?;
    if payload["payloadVersion"].as_i64() != Some(1) {
        return Err("payloadVersion must be 1");
    }
    let action = payload["action"].as_str().ok_or("action required")?;
    if matches!(action, "add" | "apply" | "change-type") {
        nonempty(&payload["type"]).ok_or("type must be nonempty")?;
    }
    if matches!(action, "add" | "apply" | "change-type" | "set-params") {
        params(&payload["params"])?;
    }
    if matches!(action, "add" | "apply") {
        nonempty(&payload["transitionId"]).ok_or("transitionId must be nonempty")?;
        positive_ticks(&payload["duration"])?;
    }
    match action {
        "add" => {
            for key in ["sourceTrackId", "elementAId", "elementBId"] {
                nonempty(&payload[key]).ok_or("source track and endpoint IDs must be nonempty")?;
            }
        }
        "apply" => {
            if !matches!(
                payload["existingPolicy"].as_str(),
                Some("change-type" | "reject-different")
            ) {
                return Err("invalid existingPolicy");
            }
            safe_integer(&payload["playheadTime"])
                .filter(|v| *v >= 0)
                .ok_or("playheadTime must be nonnegative safe integer ticks")?;
            let selection = payload["selection"]
                .as_array()
                .ok_or("selection must be an array")?;
            for selected in selection {
                fields(selected, &["trackId", "elementId"])?;
                nonempty(&selected["trackId"]).ok_or("selection trackId must be nonempty")?;
                nonempty(&selected["elementId"]).ok_or("selection elementId must be nonempty")?;
            }
        }
        _ => {
            validate_target(&payload["target"])?;
            if action == "set-duration" {
                let duration = proposal(&payload["duration"])?;
                match payload["policy"].as_str() {
                    Some("direct") => {
                        positive_ticks(&payload["duration"])?;
                    }
                    Some("properties") if duration > 0.0 => {}
                    Some("drag") => {}
                    _ => return Err("invalid duration policy or proposal"),
                }
            }
        }
    }
    Ok(())
}

// Transition traversal intentionally differs from generic inspector order: main first.
fn video_tracks(scene: &Value) -> impl Iterator<Item = (Location, &Value)> {
    scene["tracks"]
        .get("main")
        .into_iter()
        .map(|track| (("main", 0), track))
        .chain(
            scene["tracks"]["overlay"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .map(|(i, track)| (("overlay", i), track)),
        )
        .filter(|(_, track)| track["type"].as_str() == Some("video"))
}
fn track_mut(scene: &mut Value, (group, index): Location) -> Option<&mut Value> {
    let tracks = scene.get_mut("tracks")?;
    if group == "main" {
        tracks.get_mut("main")
    } else {
        tracks.get_mut(group)?.as_array_mut()?.get_mut(index)
    }
}
fn transitions(track: &Value) -> Result<&[Value], &'static str> {
    match track.get("transitions") {
        None => Ok(&[]),
        Some(Value::Array(values)) => Ok(values),
        _ => Err("transitions must be an array"),
    }
}
fn span(element: &Value) -> Result<(i64, i64), &'static str> {
    let start = safe_integer(&element["startTime"])
        .filter(|v| *v >= 0)
        .ok_or("invalid endpoint span")?;
    let duration = safe_integer(&element["duration"])
        .filter(|v| *v >= 0)
        .ok_or("invalid endpoint span")?;
    let end = start
        .checked_add(duration)
        .filter(|v| *v <= MAX_SAFE_TICK)
        .ok_or("invalid endpoint span")?;
    Ok((end, duration))
}
fn supported(element: &Value) -> bool {
    nonempty(&element["id"]).is_some()
        && matches!(
            element["type"].as_str(),
            Some("video" | "image" | "template-clip")
        )
}
fn endpoints<'a>(
    track: &'a Value,
    a: &str,
    b: &str,
) -> Result<(&'a Value, &'a Value), &'static str> {
    if a == b {
        return Err("transition endpoints must differ");
    }
    let elements = track["elements"]
        .as_array()
        .ok_or("source track elements must be an array")?;
    let a = elements
        .iter()
        .find(|e| e["id"].as_str() == Some(a))
        .ok_or("transition endpoint not found on source track")?;
    let b = elements
        .iter()
        .find(|e| e["id"].as_str() == Some(b))
        .ok_or("transition endpoint not found on source track")?;
    if !supported(a) || !supported(b) {
        return Err("unsupported transition endpoint");
    }
    span(a)?;
    span(b)?;
    Ok((a, b))
}
fn validate_existing(track: &Value, transition: &Value) -> Result<(), &'static str> {
    transition
        .as_object()
        .ok_or("transition must be an object")?;
    nonempty(&transition["id"]).ok_or("transition id must be nonempty")?;
    nonempty(&transition["type"]).ok_or("transition type must be nonempty")?;
    safe_integer(&transition["duration"])
        .filter(|v| *v >= 0)
        .ok_or("invalid existing transition duration")?;
    match transition.get("params") {
        None | Some(Value::Object(_)) => {}
        _ => return Err("existing transition params must be an object"),
    }
    match transition.get("enabled") {
        None | Some(Value::Bool(_)) => {}
        _ => return Err("existing transition enabled must be boolean"),
    }
    let a = nonempty(&transition["elementAId"]).ok_or("transition endpoint ID missing")?;
    let b = nonempty(&transition["elementBId"]).ok_or("transition endpoint ID missing")?;
    endpoints(track, a, b)?;
    Ok(())
}

#[derive(Clone, Copy)]
struct Pair<'a> {
    location: Location,
    track: &'a Value,
    a: &'a str,
    b: &'a str,
}
fn candidate<'a>(
    location: Location,
    track: &'a Value,
    a: &'a Value,
    b: &'a Value,
) -> Option<Pair<'a>> {
    let a = nonempty(&a["id"])?;
    let b = nonempty(&b["id"])?;
    endpoints(track, a, b).ok()?;
    Some(Pair {
        location,
        track,
        a,
        b,
    })
}
fn sorted_elements(track: &Value) -> Vec<&Value> {
    let mut elements: Vec<_> = track["elements"].as_array().into_iter().flatten().collect();
    // Automatic selection validates every base span first; unsupported kinds stay barriers.
    elements.sort_by_key(|e| safe_integer(&e["startTime"]));
    elements
}
fn automatic_pair<'a>(scene: &'a Value, payload: &Value) -> Result<Option<Pair<'a>>, &'static str> {
    // Validate before the selection fast path, so a nearby valid pair cannot hide
    // malformed/unsafe source elements elsewhere in the automatic search space.
    for (_, track) in video_tracks(scene) {
        let elements = track["elements"]
            .as_array()
            .ok_or("source track elements must be an array")?;
        for element in elements {
            span(element)?;
        }
    }
    if let Some(first) = payload["selection"].as_array().and_then(|s| s.first()) {
        if let Some((location, track)) =
            video_tracks(scene).find(|(_, t)| t["id"] == first["trackId"])
        {
            let elements = sorted_elements(track);
            if let Some(index) = elements.iter().position(|e| e["id"] == first["elementId"]) {
                let start = if index + 1 < elements.len() {
                    Some(index)
                } else {
                    index.checked_sub(1)
                };
                if let Some(start) = start {
                    if let Some(pair) =
                        candidate(location, track, elements[start], elements[start + 1])
                    {
                        return Ok(Some(pair));
                    }
                }
            }
        }
    }
    let playhead = safe_integer(&payload["playheadTime"]).ok_or("invalid playheadTime")?;
    let mut best: Option<(i64, Pair<'a>)> = None;
    for (location, track) in video_tracks(scene) {
        let elements = sorted_elements(track);
        for window in elements.windows(2) {
            let Some(pair) = candidate(location, track, window[0], window[1]) else {
                continue;
            };
            let Ok((end, _)) = span(window[0]) else {
                continue;
            };
            let distance = (end - playhead).abs();
            if best
                .as_ref()
                .is_none_or(|(previous, _)| distance < *previous)
            {
                best = Some((distance, pair));
            }
        }
    }
    Ok(best.map(|(_, pair)| pair))
}
fn resolve_target<'a>(scene: &'a Value, target: &Value) -> Option<(Location, &'a Value, &'a str)> {
    let query = target["query"].as_str();
    let lower = query.map(str::to_lowercase);
    for (location, track) in video_tracks(scene) {
        if target["mode"] == "exact" && track["id"] != target["sourceTrackId"] {
            continue;
        }
        let Ok(values) = transitions(track) else {
            continue;
        };
        for transition in values {
            let Some(id) = nonempty(&transition["id"]) else {
                continue;
            };
            let found = if let (Some(query), Some(lower)) = (query, lower.as_ref()) {
                id == query
                    || id.starts_with(query)
                    || transition["type"]
                        .as_str()
                        .is_some_and(|kind| kind.to_lowercase().contains(lower))
            } else {
                transition["id"] == target["transitionId"]
            };
            if found {
                return Some((location, track, id));
            }
        }
    }
    None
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
    let payload = &command["payload"];
    if let Err(detail) = validate_payload(payload) {
        return reject("payload-invalid", detail);
    }
    let Some(entry) = document["scenes"].as_array().and_then(|entries| {
        entries
            .iter()
            .find(|e| e["sceneId"].as_str() == Some(scene_id))
    }) else {
        return reject("scene-not-found", "scene not found");
    };
    let raw = match RawScene::from_payload(&entry["payload"]) {
        Ok(raw) => raw,
        Err(_) => return reject("payload-invalid", "scene must be an object"),
    };
    let scene = raw.payload();
    let Some(action) = payload["action"].as_str() else {
        return reject("payload-invalid", "action required");
    };
    let (location, track, id, append, change_type) = if matches!(action, "add" | "apply") {
        let pair = if action == "apply" {
            match automatic_pair(scene, payload) {
                Ok(Some(pair)) => pair,
                Ok(None) => return reject("element-not-found", "transition pair not found"),
                Err(detail) => return reject("payload-invalid", detail),
            }
        } else {
            let Some((location, track)) =
                video_tracks(scene).find(|(_, t)| t["id"] == payload["sourceTrackId"])
            else {
                return reject("element-not-found", "source video track not found");
            };
            let (Some(a), Some(b)) = (
                nonempty(&payload["elementAId"]),
                nonempty(&payload["elementBId"]),
            ) else {
                return reject("payload-invalid", "endpoint IDs missing");
            };
            if let Err(detail) = endpoints(track, a, b) {
                return reject("payload-invalid", detail);
            }
            Pair {
                location,
                track,
                a,
                b,
            }
        };
        let existing = match transitions(pair.track) {
            Ok(values) => values,
            Err(detail) => return reject("payload-invalid", detail),
        };
        let first = existing.iter().find(|t| {
            t["elementAId"].as_str() == Some(pair.a) && t["elementBId"].as_str() == Some(pair.b)
        });
        if action == "apply" && first.is_some() {
            let Some(first) = first else {
                return reject("payload-invalid", "transition missing");
            };
            let Some(id) = nonempty(&first["id"]) else {
                return reject("payload-invalid", "transition id must be nonempty");
            };
            (pair.location, pair.track, id, None, true)
        } else {
            let Some(id) = nonempty(&payload["transitionId"]) else {
                return reject("payload-invalid", "transitionId missing");
            };
            if existing.iter().any(|t| t["id"].as_str() == Some(id)) {
                return reject("payload-invalid", "duplicate transition id");
            }
            let duration = match positive_ticks(&payload["duration"]) {
                Ok(value) => value,
                Err(detail) => return reject("payload-invalid", detail),
            };
            let body = json!({"id":id,"type":payload["type"],"params":payload["params"],"duration":duration,"enabled":true,"elementAId":pair.a,"elementBId":pair.b});
            (pair.location, pair.track, id, Some(body), false)
        }
    } else {
        let Some((location, track, id)) = resolve_target(scene, &payload["target"]) else {
            return reject("element-not-found", "transition not found");
        };
        (location, track, id, None, action == "change-type")
    };
    let values = match transitions(track) {
        Ok(values) => values,
        Err(detail) => return reject("payload-invalid", detail),
    };
    let targets = values.iter().filter(|t| t["id"].as_str() == Some(id));
    // Removal is intentionally a lossless cleanup path: legacy documents can contain
    // orphaned or otherwise malformed transition bodies which must remain removable.
    if action != "remove" {
        for target in targets.clone() {
            if let Err(detail) = validate_existing(track, target) {
                return reject("payload-invalid", detail);
            }
        }
    }
    if change_type {
        let Some(first) = targets.clone().next() else {
            return reject("element-not-found", "transition not found");
        };
        if first["type"] == payload["type"] {
            return reject("payload-invalid", "transition type unchanged");
        }
        if action == "apply" && payload["existingPolicy"] == "reject-different" {
            return reject("payload-invalid", "transition already exists");
        }
    }
    // The first resolved transition supplies the drag cap; all same-ID records
    // receive that single value, just like the previous UI duration command.
    let duration = if action == "set-duration" {
        let proposed = match proposal(&payload["duration"]) {
            Ok(value) => value,
            Err(detail) => return reject("payload-invalid", detail),
        };
        let value = match payload["policy"].as_str() {
            Some("direct") => proposed,
            Some("properties") => proposed.round().max(MIN_DURATION as f64),
            Some("drag") => {
                let Some(first) = targets.clone().next() else {
                    return reject("element-not-found", "transition not found");
                };
                let (Some(a), Some(b)) = (
                    nonempty(&first["elementAId"]),
                    nonempty(&first["elementBId"]),
                ) else {
                    return reject("payload-invalid", "endpoint IDs missing");
                };
                let (a, b) = match endpoints(track, a, b) {
                    Ok(pair) => pair,
                    Err(detail) => return reject("payload-invalid", detail),
                };
                let (Ok((_, a)), Ok((_, b))) = (span(a), span(b)) else {
                    return reject("payload-invalid", "invalid endpoint span");
                };
                proposed
                    .min(a.min(b) as f64)
                    .max(MIN_DURATION as f64)
                    .round()
            }
            _ => return reject("payload-invalid", "invalid duration policy"),
        };
        if !value.is_finite() || value <= 0.0 || value > MAX_SAFE_TICK as f64 {
            return reject("payload-invalid", "unsafe transition duration");
        }
        Some(value as i64)
    } else {
        None
    };
    let mut draft = scene.clone();
    let Some(track) = track_mut(&mut draft, location).and_then(Value::as_object_mut) else {
        return reject("payload-invalid", "source track must be an object");
    };
    let Some(values) = track
        .entry("transitions")
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
    else {
        return reject("payload-invalid", "transitions must be an array");
    };
    if let Some(body) = append {
        values.push(body);
    } else if action == "remove" {
        values.retain(|t| t["id"].as_str() != Some(id));
    } else {
        // Validation has already covered every matching record before this clone is published.
        for target in values.iter_mut().filter(|t| t["id"].as_str() == Some(id)) {
            let Some(object) = target.as_object_mut() else {
                return reject("payload-invalid", "transition must be an object");
            };
            if change_type {
                object.insert("type".into(), payload["type"].clone());
                object.insert("params".into(), payload["params"].clone());
            } else if action == "set-params" {
                object.insert("params".into(), payload["params"].clone());
            } else if let Some(duration) = duration {
                object.insert("duration".into(), Value::from(duration));
            }
        }
    }
    EditExecOutcome::Applied {
        scene_id: scene_id.into(),
        scene_payload: draft,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scene() -> Value {
        json!({"id":"s","name":"scene","opaque":{"keep":true},"tracks":{"opaque":"container","main":{"id":"main","type":"video","name":"Main","opaque":7,"elements":[{"id":"b","type":"image","name":"B","startTime":24000,"duration":24000,"trimStart":3,"extra":"b"},{"id":"a","type":"video","name":"A","startTime":0,"duration":24000,"extra":"a"},{"id":"g","type":"gauge","name":"Gauge","startTime":48000,"duration":24000,"params":{"custom":{"keep":true}}}],"transitions":[]},"overlay":[],"audio":[]},"animations":{"unrelated":{"keep":true}}})
    }
    fn transition() -> Value {
        json!({"id":"t","type":"old","duration":18000,"elementAId":"a","elementBId":"b","params":{"old":1},"enabled":false,"opaque":{"retained":[1,2]}})
    }
    fn target() -> Value {
        json!({"mode":"exact","sourceTrackId":"main","transitionId":"t"})
    }
    fn run(scene: &Value, payload: Value) -> EditExecOutcome {
        execute(
            &json!({"scenes":[{"sceneId":"s","payload":{"scenePayload":scene,"wrapper":"keep"}}]}),
            &json!({"sceneId":"s","payload":payload}),
        )
    }
    fn applied(scene: &Value, payload: Value) -> Value {
        match run(scene, payload) {
            EditExecOutcome::Applied {
                scene_id,
                scene_payload,
            } => {
                assert_eq!(scene_id, "s");
                scene_payload
            }
            other => panic!("{other:?}"),
        }
    }
    fn rejected(scene: &Value, payload: Value, reason: &str, detail: &str) {
        match run(scene, payload) {
            EditExecOutcome::Rejected(error) => {
                assert_eq!(error.reason, reason);
                assert_eq!(error.detail, detail);
            }
            other => panic!("{other:?}"),
        }
    }
    fn apply() -> Value {
        json!({"payloadVersion":1,"action":"apply","transitionId":"new","type":"fade","params":{"nested":{"values":[true,null,2]}},"duration":120000,"selection":[],"playheadTime":24000,"existingPolicy":"change-type"})
    }

    #[test]
    fn six_actions_have_full_raw_scene_oracles() {
        let original = scene();
        let body = json!({"id":"new","type":"fade","params":{"nested":{"values":[true,null,2]}},"duration":120000,"enabled":true,"elementAId":"a","elementBId":"b"});
        let mut expected = original.clone();
        expected["tracks"]["main"]["transitions"] = json!([body]);
        assert_eq!(applied(&original, apply()), expected);
        assert_eq!(
            applied(
                &original,
                json!({"payloadVersion":1,"action":"add","sourceTrackId":"main","elementAId":"a","elementBId":"b","transitionId":"new","type":"fade","params":{"nested":{"values":[true,null,2]}},"duration":120000})
            ),
            expected
        );
        let mut source = original;
        source["tracks"]["main"]["transitions"] = json!([transition()]);
        for (payload, field, value) in [
            (
                json!({"payloadVersion":1,"action":"change-type","target":target(),"type":"new","params":{"replacement":true}}),
                "type",
                json!("new"),
            ),
            (
                json!({"payloadVersion":1,"action":"set-duration","target":target(),"duration":9999999,"policy":"direct"}),
                "duration",
                json!(9999999),
            ),
            (
                json!({"payloadVersion":1,"action":"set-params","target":target(),"params":{"replacement":true}}),
                "params",
                json!({"replacement":true}),
            ),
        ] {
            let mut expected = source.clone();
            expected["tracks"]["main"]["transitions"][0][field] = value;
            if payload["action"] == "change-type" {
                expected["tracks"]["main"]["transitions"][0]["params"] =
                    json!({"replacement":true});
            }
            assert_eq!(applied(&source, payload), expected);
        }
        let mut expected = source.clone();
        expected["tracks"]["main"]["transitions"] = json!([]);
        assert_eq!(
            applied(
                &source,
                json!({"payloadVersion":1,"action":"remove","target":target()})
            ),
            expected
        );
    }

    #[test]
    fn duration_policies_and_short_clip_minimum_win() {
        let mut source = scene();
        source["tracks"]["main"]["transitions"] = json!([transition()]);
        source["tracks"]["main"]["elements"][1]["duration"] = json!(1000);
        for (policy, proposal, expected_duration) in [
            ("direct", 1.0, 1),
            ("properties", 1.2, 12000),
            ("properties", 2400000.6, 2400001),
            ("drag", 999999.0, 12000),
            ("drag", -2.5, 12000),
        ] {
            let mut expected = source.clone();
            expected["tracks"]["main"]["transitions"][0]["duration"] = json!(expected_duration);
            assert_eq!(
                applied(
                    &source,
                    json!({"payloadVersion":1,"action":"set-duration","target":target(),"policy":policy,"duration":proposal})
                ),
                expected
            );
        }
        assert!(validate_payload(&json!({"payloadVersion":1,"action":"set-duration","target":target(),"policy":"direct","duration":1.5})).is_err());
    }

    #[test]
    fn duplicate_ids_update_only_resolved_track_and_validate_late_atomically() {
        let mut source = scene();
        source["tracks"]["main"]["transitions"] = json!([transition(), transition()]);
        let mut overlay = source["tracks"]["main"].clone();
        overlay["id"] = json!("overlay");
        source["tracks"]["overlay"] = json!([overlay]);
        let payload = json!({"payloadVersion":1,"action":"set-params","target":target(),"params":{"complete":2}});
        let mut expected = source.clone();
        for index in 0..2 {
            expected["tracks"]["main"]["transitions"][index]["params"] = json!({"complete":2});
        }
        assert_eq!(applied(&source, payload.clone()), expected);
        source["tracks"]["main"]["transitions"][1]["enabled"] = json!("invalid");
        let before = source.clone();
        assert!(matches!(
            run(&source, payload),
            EditExecOutcome::Rejected(_)
        ));
        assert_eq!(source, before);
    }

    #[test]
    fn unchanged_conflict_missing_and_explicit_append_remain_distinct() {
        let mut source = scene();
        source["tracks"]["main"]["transitions"] = json!([transition()]);
        let mut payload = apply();
        payload["type"] = json!("old");
        rejected(
            &source,
            payload.clone(),
            "payload-invalid",
            "transition type unchanged",
        );
        payload["type"] = json!("new");
        payload["existingPolicy"] = json!("reject-different");
        rejected(
            &source,
            payload,
            "payload-invalid",
            "transition already exists",
        );
        rejected(
            &scene(),
            json!({"payloadVersion":1,"action":"remove","target":target()}),
            "element-not-found",
            "transition not found",
        );
        let mut empty = scene();
        empty["tracks"]["main"]["elements"] = json!([]);
        rejected(
            &empty,
            apply(),
            "element-not-found",
            "transition pair not found",
        );
        let mut expected = source.clone();
        let mut next = transition();
        next["id"] = json!("extra");
        next["enabled"] = json!(true);
        next["params"] = json!({});
        next.as_object_mut().unwrap().remove("opaque");
        expected["tracks"]["main"]["transitions"]
            .as_array_mut()
            .unwrap()
            .push(next);
        assert_eq!(
            applied(
                &source,
                json!({"payloadVersion":1,"action":"add","sourceTrackId":"main","elementAId":"a","elementBId":"b","transitionId":"extra","type":"old","params":{},"duration":18000})
            ),
            expected
        );
    }

    #[test]
    fn first_match_has_no_global_exact_priority() {
        let mut source = scene();
        let mut prefix = transition();
        prefix["id"] = json!("t-prefix");
        source["tracks"]["main"]["transitions"] = json!([prefix, transition()]);
        let mut expected = source.clone();
        expected["tracks"]["main"]["transitions"]
            .as_array_mut()
            .unwrap()
            .remove(0);
        assert_eq!(
            applied(
                &source,
                json!({"payloadVersion":1,"action":"remove","target":{"mode":"first-match","query":"t"}})
            ),
            expected
        );
    }

    #[test]
    fn strict_nested_allowlists_and_recursive_portability() {
        for invalid in [
            json!({"extra":1}),
            json!({"target":{"mode":"exact","sourceTrackId":"main","transitionId":"t","query":"x"}}),
            json!({"params":{"nested":{"buffer":[]}}}),
            json!({"params":{"nested":["data:VIDEO/mp4;base64,x"]}}),
            json!({"params":{"nested":{"pixels":[]}}}),
        ] {
            let mut payload =
                json!({"payloadVersion":1,"action":"set-params","target":target(),"params":{}});
            for (key, value) in invalid.as_object().unwrap() {
                payload[key] = value.clone();
            }
            assert!(validate_payload(&payload).is_err(), "{payload}");
        }
        let mut payload = apply();
        payload["selection"] = json!([{"trackId":"main","elementId":"a","extra":1}]);
        assert!(validate_payload(&payload).is_err());
    }
    #[test]
    fn automatic_selection_last_fallback_ties_and_barriers() {
        let mut source = scene();
        source["tracks"]["main"]["elements"] = json!([
            {"id":"c","type":"template-clip","name":"C","startTime":24000,"duration":24000},
            {"id":"a","type":"video","name":"A","startTime":0,"duration":24000},
            {"id":"b","type":"image","name":"B","startTime":0,"duration":24000}
        ]);
        let mut overlay = source["tracks"]["main"].clone();
        overlay["id"] = json!("overlay");
        source["tracks"]["overlay"] = json!([overlay]);
        for (selection, location, a, b) in [
            (json!([]), "main", "a", "b"),
            (
                json!([{"trackId":"main","elementId":"c"}]),
                "main",
                "b",
                "c",
            ),
            (
                json!([{"trackId":"missing","elementId":"missing"},{"trackId":"main","elementId":"c"}]),
                "main",
                "a",
                "b",
            ),
            (
                json!([{"trackId":"overlay","elementId":"c"}]),
                "overlay",
                "b",
                "c",
            ),
        ] {
            let mut payload = apply();
            payload["selection"] = selection;
            let mut expected = source.clone();
            let collection = if location == "main" {
                &mut expected["tracks"]["main"]["transitions"]
            } else {
                &mut expected["tracks"]["overlay"][0]["transitions"]
            };
            *collection = json!([{"id":"new","type":"fade","params":{"nested":{"values":[true,null,2]}},"duration":120000,"enabled":true,"elementAId":a,"elementBId":b}]);
            assert_eq!(applied(&source, payload), expected);
        }
        source["tracks"]["overlay"] = json!([]);
        source["tracks"]["main"]["elements"][2]["type"] = json!("gauge");
        rejected(
            &source,
            apply(),
            "element-not-found",
            "transition pair not found",
        );
    }

    #[test]
    fn explicit_pair_is_not_normalized_and_orphan_removal_stays_lossless() {
        let mut source = scene();
        source["tracks"]["main"]["elements"][0]["startTime"] = json!(40000);
        let request = json!({"payloadVersion":1,"action":"add","sourceTrackId":"main","elementAId":"b","elementBId":"a","transitionId":"stable-id","type":"fade","params":{},"duration":900000});
        let mut expected = source.clone();
        expected["tracks"]["main"]["transitions"] = json!([{"id":"stable-id","type":"fade","params":{},"duration":900000,"enabled":true,"elementAId":"b","elementBId":"a"}]);
        assert_eq!(applied(&source, request), expected);
        let mut orphan = transition();
        orphan["elementAId"] = json!("missing");
        orphan["duration"] = json!("unsafe");
        orphan["enabled"] = json!("invalid");
        source["tracks"]["main"]["transitions"] = json!([orphan]);
        let mut expected = source.clone();
        expected["tracks"]["main"]["transitions"] = json!([]);
        assert_eq!(
            applied(
                &source,
                json!({"payloadVersion":1,"action":"remove","target":target()})
            ),
            expected
        );
        let mut overlay = transition();
        overlay["id"] = json!("t");
        source["tracks"]["overlay"] = json!([{"id":"overlay","type":"video","name":"Overlay","elements":[],"transitions":[overlay]}]);
        source["tracks"]["main"]["transitions"] = json!([transition()]);
        source["tracks"]["main"]["elements"][1]["startTime"] = json!(9007199254740991_i64);
        let mut expected = source.clone();
        expected["tracks"]["main"]["transitions"] = json!([]);
        assert_eq!(
            applied(
                &source,
                json!({"payloadVersion":1,"action":"remove","target":target()})
            ),
            expected
        );
    }

    #[test]
    fn drag_uses_first_duplicate_cap_for_all_matches() {
        let mut source = scene();
        source["tracks"]["main"]["elements"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"c","type":"image","name":"C","startTime":72000,"duration":4000}));
        let mut second = transition();
        second["elementAId"] = json!("b");
        second["elementBId"] = json!("c");
        source["tracks"]["main"]["transitions"] = json!([transition(), second]);
        source["tracks"]["main"]["elements"][1]["duration"] = json!(13000);
        let mut expected = source.clone();
        for i in 0..2 {
            expected["tracks"]["main"]["transitions"][i]["duration"] = json!(13000);
        }
        assert_eq!(
            applied(
                &source,
                json!({"payloadVersion":1,"action":"set-duration","target":target(),"policy":"drag","duration":40000})
            ),
            expected
        );
    }

    #[test]
    fn existing_apply_resets_only_type_params_and_keeps_optional_defaults_absent() {
        let mut source = scene();
        let mut existing = transition();
        existing.as_object_mut().unwrap().remove("enabled");
        existing.as_object_mut().unwrap().remove("params");
        source["tracks"]["main"]["transitions"] = json!([existing]);
        let mut expected = source.clone();
        expected["tracks"]["main"]["transitions"][0]["type"] = json!("fade");
        expected["tracks"]["main"]["transitions"][0]["params"] =
            json!({"nested":{"values":[true,null,2]}});
        assert_eq!(applied(&source, apply()), expected);
        let mut expected = source.clone();
        expected["tracks"]["main"]["transitions"][0]["duration"] = json!(1);
        assert_eq!(
            applied(
                &source,
                json!({"payloadVersion":1,"action":"set-duration","target":target(),"policy":"direct","duration":1})
            ),
            expected
        );
    }

    #[test]
    fn unsafe_spans_duplicate_ids_and_source_guard_are_rejected() {
        let add = json!({"payloadVersion":1,"action":"add","sourceTrackId":"main","elementAId":"a","elementBId":"b","transitionId":"t","type":"fade","params":{},"duration":1});
        let mut source = scene();
        source["tracks"]["main"]["transitions"] = json!([transition()]);
        rejected(
            &source,
            add.clone(),
            "payload-invalid",
            "duplicate transition id",
        );
        let mut source = scene();
        source["tracks"]["main"]["elements"][1]["startTime"] = json!(9007199254740991_i64);
        rejected(
            &source,
            add.clone(),
            "payload-invalid",
            "invalid endpoint span",
        );
        let mut source = scene();
        source["tracks"]["main"]["type"] = json!("audio");
        rejected(
            &source,
            add,
            "element-not-found",
            "source video track not found",
        );
        for duration in [json!(0), json!(-1), json!(1.5), json!(9007199254740992_u64)] {
            let mut payload = apply();
            payload["duration"] = duration;
            assert!(validate_payload(&payload).is_err());
        }
    }

    #[test]
    fn integral_float_input_normalizes_new_transition_duration_only() {
        let source = scene();
        let mut payload = apply();
        payload["duration"] = json!(1.0);
        let mut expected = source.clone();
        expected["tracks"]["main"]["transitions"] = json!([{"id":"new","type":"fade","duration":1,"params":{"nested":{"values":[true,null,2]}},"enabled":true,"elementAId":"a","elementBId":"b"}]);
        let actual = applied(&source, payload);
        assert!(actual["tracks"]["main"]["transitions"][0]["duration"].is_i64());
        assert_eq!(actual, expected);
        let actual = applied(
            &source,
            json!({"payloadVersion":1,"action":"add","sourceTrackId":"main","elementAId":"a","elementBId":"b","transitionId":"new","type":"fade","params":{"nested":{"values":[true,null,2]}},"duration":1.0}),
        );
        assert!(actual["tracks"]["main"]["transitions"][0]["duration"].is_i64());
        assert_eq!(actual, expected);
    }

    #[test]
    fn automatic_selection_rejects_unsafe_later_clip_without_publication() {
        let mut source = scene();
        source["tracks"]["main"]["elements"].as_array_mut().unwrap().push(json!({"id":"third","type":"image","name":"Third","startTime":72000,"duration":24000}));
        source["tracks"]["main"]["elements"].as_array_mut().unwrap().push(json!({"id":"unsafe","type":"video","name":"Unsafe","startTime":9007199254740991_i64,"duration":1}));
        let original = source.clone();
        let mut payload = apply();
        payload["selection"] = json!([{"trackId":"main","elementId":"a"}]);
        rejected(&source, payload, "payload-invalid", "invalid endpoint span");
        assert_eq!(source, original);
        source["tracks"]["main"]["elements"][4]["startTime"] = json!(0.5);
        rejected(&source, apply(), "payload-invalid", "invalid endpoint span");
    }
}
