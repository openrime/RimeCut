//! One-hop legacy template propagation, preserving raw fields and host timestamps.
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Another scene's bare payload to commit atomically alongside the primary edit.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenePayloadUpdate {
    pub scene_id: String,
    pub scene_payload: Value,
}

fn inner(entry: &Value) -> Option<&Value> {
    entry
        .get("payload")
        .and_then(|p| p.get("scenePayload").or(Some(p)))
}
fn inner_mut(entry: &mut Value) -> Option<&mut Value> {
    let p = entry.get_mut("payload")?;
    if p.get("scenePayload").is_some() {
        p.get_mut("scenePayload")
    } else {
        Some(p)
    }
}

/// Refresh matching main-track clips in the first main scene only.
/// Both document entries and `edited_scene` may carry `scenePayload` wrappers;
/// results are bare scene payloads. This function never mutates the document.
pub fn synchronize_template_scene_snapshots(
    document: &Value,
    edited_scene_id: &str,
    edited_scene: &Value,
) -> Result<Vec<ScenePayloadUpdate>, String> {
    if edited_scene_id.is_empty() {
        return Err("edited scene id must be non-empty".into());
    }
    let edited_scene = edited_scene.get("scenePayload").unwrap_or(edited_scene);
    if !edited_scene.is_object() {
        return Err("edited scene must be an object".into());
    }
    if let Some(id) = edited_scene.get("id") {
        if id.as_str() != Some(edited_scene_id) {
            return Err("edited scene id does not match edited_scene_id".into());
        }
    }
    let entries = document
        .get("scenes")
        .and_then(Value::as_array)
        .ok_or("scenes must be an array")?;
    let source_id = edited_scene_id;
    let main = entries.iter().find(|e| {
        inner(e)
            .and_then(|s| s.get("isMain"))
            .and_then(Value::as_bool)
            == Some(true)
    });
    let Some(main) = main else {
        return Ok(Vec::new());
    };
    let main_id = main
        .get("sceneId")
        .and_then(Value::as_str)
        .or_else(|| inner(main)?.get("id").and_then(Value::as_str));
    if main_id == Some(edited_scene_id) || source_id == main_id.unwrap_or("") {
        return Ok(Vec::new());
    }
    let main_scene = inner(main).ok_or("main scene payload missing")?;
    let elems = main_scene
        .get("tracks")
        .and_then(|t| t.get("main"))
        .and_then(|t| t.get("elements"))
        .and_then(Value::as_array);
    let matches = elems
        .map(|es| {
            es.iter().any(|e| {
                e.get("type").and_then(Value::as_str) == Some("template-clip")
                    && e.get("templateId").and_then(Value::as_str) == Some(source_id)
            })
        })
        .unwrap_or(false);
    if !matches {
        return Ok(Vec::new());
    }
    let mut updated = main.clone();
    let scene = inner_mut(&mut updated).ok_or("main scene payload missing")?;
    let elements = scene
        .get_mut("tracks")
        .and_then(|t| t.get_mut("main"))
        .and_then(|t| t.get_mut("elements"))
        .and_then(Value::as_array_mut)
        .ok_or("main track missing")?;
    for element in elements {
        if element.get("type").and_then(Value::as_str) == Some("template-clip")
            && element.get("templateId").and_then(Value::as_str) == Some(source_id)
        {
            if let Some(obj) = element.as_object_mut() {
                obj.insert("templateScene".into(), edited_scene.clone());
            }
        }
    }
    let out_id = main_id.ok_or("main scene id missing")?.to_owned();
    if updated == *main {
        return Ok(Vec::new());
    }
    Ok(vec![ScenePayloadUpdate {
        scene_id: out_id,
        scene_payload: inner(&updated)
            .cloned()
            .ok_or("main scene payload missing")?,
    }])
}
