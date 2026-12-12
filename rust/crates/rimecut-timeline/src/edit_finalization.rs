//! Shared final project settings for complete semantic animation and speed edits.
use serde_json::{Map, Value};

use crate::{RawScene, ScenePayloadUpdate};

/// Whether an envelope participates in the complete semantic authoring contract.
/// Historical command journals retain their established finalization behavior.
pub fn is_semantic_timeline_edit(command: &Value) -> bool {
    match command.get("kind").and_then(Value::as_str) {
        Some(
            "timeline.duplicate"
            | "timeline.paste"
            | "timeline.resize"
            | "timeline.edit-animation"
            | "timeline.edit-retime"
            | "timeline.edit-movement",
        ) => true,
        Some("timeline.edit-element") => {
            command["payload"]["action"].as_str() == Some("set-timing")
        }
        Some("timeline.batch") => command["payload"]["operations"]
            .as_array()
            .is_some_and(|operations| operations.iter().any(is_semantic_timeline_edit)),
        _ => false,
    }
}

fn is_duration_affecting_timeline_edit(command: &Value) -> bool {
    match command.get("kind").and_then(Value::as_str) {
        Some(
            "timeline.insert"
            | "timeline.trim"
            | "timeline.resize"
            | "timeline.move"
            | "timeline.split"
            | "timeline.delete"
            | "timeline.ripple-delete"
            | "timeline.duplicate"
            | "timeline.paste"
            | "timeline.add-track"
            | "timeline.remove-track"
            | "timeline.toggle-source-audio"
            | "timeline.edit-animation"
            | "timeline.edit-retime"
            | "timeline.edit-movement",
        ) => true,
        Some("timeline.edit-element") => matches!(
            command["payload"]["action"].as_str(),
            Some("set-timing" | "set-template-override")
        ),
        Some("timeline.batch") => command["payload"]["operations"]
            .as_array()
            .is_some_and(|operations| operations.iter().any(is_duration_affecting_timeline_edit)),
        _ => false,
    }
}

fn final_scene<'a>(
    entry: &'a Value,
    edited_scene_id: &str,
    edited_scene: &'a Value,
    related_scenes: &'a [ScenePayloadUpdate],
) -> Result<&'a Value, String> {
    let scene_id = entry["sceneId"]
        .as_str()
        .ok_or("sceneId must be a string")?;
    if scene_id == edited_scene_id {
        return Ok(edited_scene.get("scenePayload").unwrap_or(edited_scene));
    }
    if let Some(related) = related_scenes
        .iter()
        .find(|scene| scene.scene_id == scene_id)
    {
        return Ok(&related.scene_payload);
    }
    let payload = entry.get("payload").ok_or("scene payload is missing")?;
    Ok(payload.get("scenePayload").unwrap_or(payload))
}

/// Derive the portable project duration from resolved raw scenes. Resolution
/// remains lazy so entries after the selected first main scene are not decoded.
pub fn project_duration_microseconds<'a>(
    scenes: impl IntoIterator<Item = Result<&'a Value, String>>,
) -> Result<u64, String> {
    let mut first = None;
    let mut main = None;
    for scene in scenes {
        let scene = scene?;
        if first.is_none() {
            first = Some(scene);
        }
        if scene["isMain"].as_bool() == Some(true) {
            main = Some(scene);
            break;
        }
    }
    let ticks = match main.or(first) {
        Some(scene) if scene.get("tracks").is_some() => RawScene::from_payload(scene)
            .and_then(RawScene::duration_ticks)
            .map_err(|error| error.to_string())?
            .max(0),
        _ => 0,
    };
    let tick_rate = i128::from(time::TICKS_PER_SECOND);
    let micros = (i128::from(ticks) * 1_000_000 + tick_rate / 2) / tick_rate;
    if micros > 9_007_199_254_740_991 {
        return Err("project duration exceeds safe integer microseconds".into());
    }
    Ok(micros as u64)
}

/// Compute duration from the final main scene (or first scene), after related
/// template snapshots have been synchronized. Hosts only apply this data delta;
/// they do not implement a second duration policy.
pub fn finalize_semantic_edit_settings(
    document: &Value,
    command: &Value,
    edited_scene_id: &str,
    edited_scene: &Value,
    related_scenes: &[ScenePayloadUpdate],
    project_settings: Option<&Value>,
) -> Result<Option<Value>, String> {
    if !is_duration_affecting_timeline_edit(command) {
        return Ok(project_settings.cloned());
    }
    let entries = document["scenes"]
        .as_array()
        .ok_or("scenes must be an array")?;
    let micros = project_duration_microseconds(
        entries
            .iter()
            .map(|entry| final_scene(entry, edited_scene_id, edited_scene, related_scenes)),
    )?;
    let mut settings = match project_settings {
        Some(settings) => settings
            .as_object()
            .ok_or("projectSettings must be an object")?
            .clone(),
        None => Map::new(),
    };
    let duration = Value::from(micros as u64);
    if document["timeline"]["durationMicroseconds"] != duration {
        settings.insert("durationMicroseconds".into(), duration);
    }
    Ok((!settings.is_empty()).then_some(Value::Object(settings)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scene(id: &str, is_main: bool, duration: i64) -> Value {
        json!({"id":id,"isMain":is_main,"tracks":{"main":{"id":"main","name":"Main","type":"video","elements":[{"id":"clip","type":"future-element","startTime":0,"duration":duration}]},"overlay":[],"audio":[]}})
    }

    fn make_document(scenes: Vec<Value>, duration: u64) -> Value {
        json!({"timeline":{"durationMicroseconds":duration},"scenes":scenes.into_iter().map(|payload| json!({"sceneId":payload["id"],"payload":{"scenePayload":payload,"opaque":true}})).collect::<Vec<_>>()})
    }

    #[test]
    fn main_scene_final_duration_uses_exact_tick_units_and_preserves_other_settings() {
        let original = scene("main", true, 120_000);
        let document = make_document(vec![scene("first", false, 900_000), original], 1_000_000);
        let command = json!({"kind":"timeline.edit-retime"});
        let edited = scene("main", true, 60_000);
        let settings = json!({"frameRateNumerator":24});
        assert_eq!(
            finalize_semantic_edit_settings(
                &document,
                &command,
                "main",
                &edited,
                &[],
                Some(&settings)
            )
            .unwrap(),
            Some(json!({"durationMicroseconds":500_000,"frameRateNumerator":24}))
        );
        for (ticks, micros) in [(1, 8), (2, 17), (3, 25)] {
            assert_eq!(
                finalize_semantic_edit_settings(
                    &document,
                    &command,
                    "main",
                    &scene("main", true, ticks),
                    &[],
                    None
                )
                .unwrap(),
                Some(json!({"durationMicroseconds":micros}))
            );
        }
    }

    #[test]
    fn related_main_fallback_noop_and_frozen_legacy_contracts_are_distinct() {
        let main = scene("main", true, 120_000);
        let document = make_document(
            vec![scene("source", false, 240_000), main.clone()],
            1_000_000,
        );
        let command = json!({"kind":"timeline.batch","payload":{"operations":[{"kind":"timeline.edit-animation"}]}});
        assert_eq!(
            finalize_semantic_edit_settings(
                &document,
                &command,
                "source",
                &scene("source", false, 60_000),
                &[],
                None
            )
            .unwrap(),
            None
        );
        let related = [ScenePayloadUpdate {
            scene_id: "main".into(),
            scene_payload: scene("main", true, 240_000),
        }];
        assert_eq!(
            finalize_semantic_edit_settings(
                &document,
                &command,
                "source",
                &scene("source", false, 60_000),
                &related,
                None
            )
            .unwrap(),
            Some(json!({"durationMicroseconds":2_000_000}))
        );
        for kind in [
            "timeline.trim",
            "timeline.insert",
            "timeline.move",
            "timeline.delete",
            "timeline.split",
            "timeline.add-track",
            "timeline.toggle-source-audio",
        ] {
            let duration_command = json!({"kind":kind});
            assert_eq!(
                finalize_semantic_edit_settings(
                    &document,
                    &duration_command,
                    "main",
                    &scene("main", true, 60_000),
                    &[],
                    None
                )
                .unwrap(),
                Some(json!({"durationMicroseconds":500_000})),
                "{kind} must finalize duration"
            );
        }
        let fallback = make_document(vec![scene("first", false, 2)], 0);
        assert_eq!(
            finalize_semantic_edit_settings(
                &fallback,
                &command,
                "first",
                &scene("first", false, 2),
                &[],
                None
            )
            .unwrap(),
            Some(json!({"durationMicroseconds":17}))
        );
    }

    #[test]
    fn unsafe_final_duration_rejects_without_mutating_inputs() {
        let document = make_document(vec![scene("main", true, 120_000)], 1_000_000);
        let before = document.clone();
        assert!(finalize_semantic_edit_settings(
            &document,
            &json!({"kind":"timeline.edit-retime"}),
            "main",
            &scene("main", true, 9_007_199_254_740_991),
            &[],
            None
        )
        .is_err());
        assert_eq!(document, before);
    }
}
