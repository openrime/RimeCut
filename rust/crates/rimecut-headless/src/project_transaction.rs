use crate::{
    canonical_json_string, ProjectDocument, ProjectMediaRef, ProjectRenderSettings,
    ProjectSceneRef, TimelineBatchOperation,
};
use rimecut_timeline::TIMELINE_OWNER_FEATURE_ID;
use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const MAX_OPERATIONS: usize = 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const PROJECT_TRANSACTION_PAYLOAD_VERSION_LATEST: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectTransactionHistory {
    Record,
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(try_from = "Value")]
pub struct ProjectTransactionPayload {
    #[serde(rename = "payloadVersion")]
    pub payload_version: u32,
    pub history: ProjectTransactionHistory,
    pub operations: Vec<ProjectTransactionOperation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", deny_unknown_fields)]
pub enum ProjectTransactionOperation {
    #[serde(rename = "scene.create")]
    SceneCreate {
        #[serde(rename = "sceneId")]
        scene_id: String,
        #[serde(rename = "mainTrackId")]
        main_track_id: String,
        name: String,
        #[serde(rename = "isMain")]
        is_main: bool,
        #[serde(rename = "createdAt")]
        created_at: String,
        #[serde(rename = "updatedAt")]
        updated_at: String,
    },
    #[serde(rename = "scene.insert")]
    SceneInsert { scene: ProjectSceneRef },
    #[serde(rename = "scene.replace-content")]
    SceneReplaceContent { scene: ProjectSceneRef },
    #[serde(rename = "scene.rename")]
    SceneRename {
        #[serde(rename = "sceneId")]
        scene_id: String,
        name: String,
        #[serde(rename = "updatedAt")]
        updated_at: String,
    },
    #[serde(rename = "scene.remove")]
    SceneRemove {
        #[serde(rename = "sceneIds")]
        scene_ids: Vec<String>,
    },
    #[serde(rename = "scene.reorder")]
    SceneReorder {
        #[serde(rename = "fromIndex")]
        from_index: i64,
        #[serde(rename = "toIndex")]
        to_index: i64,
    },
    #[serde(rename = "scene.repair")]
    SceneRepair {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "createMain"
        )]
        create_main: Option<CreateMainScene>,
    },
    #[serde(rename = "scene.set-current")]
    SceneSetCurrent {
        #[serde(rename = "sceneId")]
        scene_id: String,
    },
    #[serde(rename = "project.update-settings")]
    ProjectUpdateSettings { updates: SettingsUpdates },
    #[serde(rename = "project.update-metadata")]
    ProjectUpdateMetadata { updates: MetadataUpdates },
    #[serde(rename = "media.import")]
    MediaImport { media: ProjectMediaRef },
    #[serde(rename = "media.remove")]
    MediaRemove {
        #[serde(rename = "mediaIds")]
        media_ids: Vec<String>,
    },
    #[serde(rename = "scene.edit-timeline")]
    SceneEditTimeline {
        #[serde(rename = "sceneId")]
        scene_id: String,
        operations: Vec<TimelineBatchOperation>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateMainScene {
    #[serde(rename = "sceneId")]
    pub scene_id: String,
    #[serde(rename = "mainTrackId")]
    pub main_track_id: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsUpdates {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "frameRateNumerator"
    )]
    pub frame_rate_numerator: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "frameRateDenominator"
    )]
    pub frame_rate_denominator: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "canvasSizeMode"
    )]
    pub canvas_size_mode: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nullable_value",
        rename = "lastCustomCanvasSize"
    )]
    pub last_custom_canvas_size: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nullable_value",
        rename = "originalCanvasSize"
    )]
    pub original_canvas_size: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Map<String, Value>>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MetadataUpdates {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "updatedAtMs"
    )]
    pub updated_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ProjectTransactionExecution {
    Unchanged,
    Changed {
        document: ProjectDocument,
        delta: DocumentDelta,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentDelta {
    pub changes: Vec<DocumentChange>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentChange {
    pub path: String,
    pub before: JsonPresence,
    pub after: JsonPresence,
}
#[derive(Debug, Clone, PartialEq)]
pub enum JsonPresence {
    Absent,
    Present(Value),
}
impl JsonPresence {
    pub fn absent() -> Self {
        Self::Absent
    }
    pub fn present(value: Value) -> Self {
        Self::Present(value)
    }
    pub fn is_present(&self) -> bool {
        matches!(self, Self::Present(_))
    }
    pub fn value(&self) -> Option<&Value> {
        if let Self::Present(v) = self {
            Some(v)
        } else {
            None
        }
    }
}
impl Serialize for JsonPresence {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state =
            serializer.serialize_struct("JsonPresence", if self.is_present() { 2 } else { 1 })?;
        state.serialize_field("present", &self.is_present())?;
        if let Self::Present(v) = self {
            state.serialize_field("value", v)?;
        }
        state.end()
    }
}
impl<'de> Deserialize<'de> for JsonPresence {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut map = Map::<String, Value>::deserialize(deserializer)?;
        match map.remove("present") {
            Some(Value::Bool(false)) if map.is_empty() => Ok(Self::Absent),
            Some(Value::Bool(true)) if map.len() == 1 => map
                .remove("value")
                .map(Self::Present)
                .ok_or_else(|| serde::de::Error::custom("present value is required")),
            _ => Err(serde::de::Error::custom("invalid JSON presence")),
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTransactionRejection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_index: Option<usize>,
    pub reason: String,
    pub detail: String,
}
impl std::fmt::Display for ProjectTransactionRejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.reason, self.detail)
    }
}
impl std::error::Error for ProjectTransactionRejection {}
fn reject(
    index: Option<usize>,
    reason: &str,
    detail: impl Into<String>,
) -> ProjectTransactionRejection {
    ProjectTransactionRejection {
        operation_index: index,
        reason: reason.into(),
        detail: detail.into(),
    }
}

pub fn validate_project_transaction_payload(
    value: &Value,
) -> Result<(), ProjectTransactionRejection> {
    parse_payload(value.clone()).map(|_| ())
}
impl TryFrom<Value> for ProjectTransactionPayload {
    type Error = ProjectTransactionRejection;
    fn try_from(value: Value) -> Result<Self, Self::Error> {
        parse_payload(value)
    }
}
fn parse_payload(value: Value) -> Result<ProjectTransactionPayload, ProjectTransactionRejection> {
    let object = value
        .as_object()
        .ok_or_else(|| reject(None, "payload-invalid", "payload must be an object"))?;
    if object
        .keys()
        .any(|k| !matches!(k.as_str(), "payloadVersion" | "history" | "operations"))
    {
        return Err(reject(
            None,
            "payload-invalid",
            "invalid payload envelope or version",
        ));
    }
    let version = object
        .get("payloadVersion")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| *v == 1 || *v == PROJECT_TRANSACTION_PAYLOAD_VERSION_LATEST)
        .ok_or_else(|| {
            reject(
                None,
                "payload-invalid",
                "invalid payload envelope or version",
            )
        })?;
    let history: ProjectTransactionHistory =
        serde_json::from_value(object.get("history").cloned().unwrap_or(Value::Null))
            .map_err(|e| reject(None, "payload-invalid", e.to_string()))?;
    let ops = object
        .get("operations")
        .and_then(Value::as_array)
        .ok_or_else(|| reject(None, "payload-invalid", "operations must be an array"))?;
    if ops.is_empty() || ops.len() > MAX_OPERATIONS {
        return Err(reject(
            None,
            "payload-invalid",
            "operations must contain 1..=1024 operations",
        ));
    }
    let mut operations = Vec::with_capacity(ops.len());
    for (i, raw) in ops.iter().enumerate() {
        if !portable_json(raw) {
            return Err(reject(
                Some(i),
                "payload-invalid",
                "operation contains non-portable JSON or runtime data",
            ));
        }
        if raw.get("createMain").is_some_and(Value::is_null) {
            return Err(reject(
                Some(i),
                "payload-invalid",
                "createMain cannot be null",
            ));
        }
        if let Some(updates) = raw.get("updates").and_then(Value::as_object) {
            if updates.iter().any(|(k, v)| {
                v.is_null() && !matches!(k.as_str(), "originalCanvasSize" | "lastCustomCanvasSize")
            }) {
                return Err(reject(
                    Some(i),
                    "payload-invalid",
                    "non-nullable update cannot be null",
                ));
            }
        }
        let op: ProjectTransactionOperation = serde_json::from_value(raw.clone())
            .map_err(|e| reject(Some(i), "payload-invalid", e.to_string()))?;
        validate_operation(&op, i, version)?;
        operations.push(op);
    }
    Ok(ProjectTransactionPayload {
        payload_version: version,
        history,
        operations,
    })
}
fn nullable_value<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}
fn validate_operation(
    op: &ProjectTransactionOperation,
    i: usize,
    version: u32,
) -> Result<(), ProjectTransactionRejection> {
    let fail = |d: String| reject(Some(i), "payload-invalid", d);
    let ident = |s: &str, n: &str| {
        if s.is_empty() {
            Err(fail(format!("{n} must be a non-empty string")))
        } else {
            Ok(())
        }
    };
    let date = |s: &str, n: &str| {
        if valid_date(s) {
            Ok(())
        } else {
            Err(fail(format!("{n} must be a valid UTC ISO timestamp")))
        }
    };
    match op {
        ProjectTransactionOperation::SceneCreate {
            scene_id,
            main_track_id,
            created_at,
            updated_at,
            ..
        } => {
            ident(scene_id, "sceneId")?;
            ident(main_track_id, "mainTrackId")?;
            date(created_at, "createdAt")?;
            date(updated_at, "updatedAt")?;
        }
        ProjectTransactionOperation::SceneInsert { scene }
        | ProjectTransactionOperation::SceneReplaceContent { scene } => {
            ident(&scene.scene_id, "scene.sceneId")?;
            if scene.owner_feature_id != TIMELINE_OWNER_FEATURE_ID
                || scene.payload_schema_version != 1
            {
                return Err(fail(
                    "scene must use rimecut.timeline payload schema version 1".into(),
                ));
            }
            if let Some(wrapper) = scene
                .payload
                .as_object()
                .and_then(|o| o.get("scenePayload").map(|_| o))
            {
                if wrapper.get("ownerFeatureId").and_then(Value::as_str)
                    != Some(TIMELINE_OWNER_FEATURE_ID)
                    || wrapper.get("payloadSchemaVersion").and_then(Value::as_u64) != Some(1)
                {
                    return Err(fail(
                        "scene wrapper must use rimecut.timeline payload schema version 1".into(),
                    ));
                }
            }
            let inner = inner_scene(&scene.payload);
            if inner.get("id").and_then(Value::as_str) != Some(scene.scene_id.as_str()) {
                return Err(fail("scene inner id must match sceneId".into()));
            }
            rimecut_timeline::assert_no_pixel_payload(&scene.payload)
                .map_err(|e| fail(e.to_string()))?;
        }
        ProjectTransactionOperation::SceneRename {
            scene_id,
            updated_at,
            ..
        } => {
            ident(scene_id, "sceneId")?;
            date(updated_at, "updatedAt")?;
        }
        ProjectTransactionOperation::SceneRemove { scene_ids } => {
            if scene_ids.is_empty() || scene_ids.len() > MAX_OPERATIONS {
                return Err(fail("sceneIds must contain 1..=1024 IDs".into()));
            }
            let mut set = HashSet::new();
            for id in scene_ids {
                ident(id, "sceneIds item")?;
                if !set.insert(id) {
                    return Err(fail("sceneIds must be unique".into()));
                }
            }
        }
        ProjectTransactionOperation::SceneReorder {
            from_index,
            to_index,
        } => {
            if from_index.unsigned_abs() > MAX_SAFE_INTEGER
                || to_index.unsigned_abs() > MAX_SAFE_INTEGER
            {
                return Err(fail("indices must be safe integers".into()));
            }
        }
        ProjectTransactionOperation::SceneRepair {
            create_main: Some(c),
        } => {
            ident(&c.scene_id, "createMain.sceneId")?;
            ident(&c.main_track_id, "createMain.mainTrackId")?;
            date(&c.created_at, "createMain.createdAt")?;
            date(&c.updated_at, "createMain.updatedAt")?;
        }
        ProjectTransactionOperation::SceneRepair { create_main: None } => {}
        ProjectTransactionOperation::SceneSetCurrent { scene_id } => ident(scene_id, "sceneId")?,
        ProjectTransactionOperation::ProjectUpdateSettings { updates } => {
            if updates.frame_rate_numerator == Some(0)
                || updates.frame_rate_denominator == Some(0)
                || updates.width == Some(0)
                || updates.height == Some(0)
            {
                return Err(fail(
                    "frame rate and canvas dimensions must be positive".into(),
                ));
            }
            if updates
                .canvas_size_mode
                .as_deref()
                .is_some_and(|s| s != "preset" && s != "custom")
            {
                return Err(fail("canvasSizeMode must be preset or custom".into()));
            }
            for (name, value) in [
                ("background", &updates.background),
                ("lastCustomCanvasSize", &updates.last_custom_canvas_size),
                ("originalCanvasSize", &updates.original_canvas_size),
            ] {
                if let Some(v) = value {
                    if name == "background" && !v.is_object() {
                        return Err(fail("background must be an object".into()));
                    }
                    if name != "background" && !v.is_null() {
                        let o = v
                            .as_object()
                            .ok_or_else(|| fail(format!("{name} must be an object or null")))?;
                        for dim in ["width", "height"] {
                            if !o
                                .get(dim)
                                .and_then(Value::as_u64)
                                .is_some_and(|n| n > 0 && n <= u32::MAX as u64)
                            {
                                return Err(fail(format!("{name}.{dim} must be a positive u32")));
                            }
                        }
                    }
                }
            }
            if updates.extensions.is_some()
                && updates
                    .extensions
                    .as_ref()
                    .is_some_and(|e| !portable_json(&Value::Object(e.clone())))
            {
                return Err(fail("extensions must contain portable JSON".into()));
            }
            if serde_json::to_value(updates)
                .map(|v| v.as_object().is_some_and(Map::is_empty))
                .unwrap_or(true)
            {
                return Err(fail("settings updates must be non-empty".into()));
            }
        }
        ProjectTransactionOperation::MediaImport { media } => {
            if version != PROJECT_TRANSACTION_PAYLOAD_VERSION_LATEST {
                return Err(fail("media operations require payloadVersion 2".into()));
            }
            ident(&media.media_id, "media.mediaId")?;
            if media.descriptor_version == 0
                || !media.metadata.is_object()
                || !portable_json(&media.metadata)
            {
                return Err(fail(
                    "media descriptor and metadata must be a portable object".into(),
                ));
            }
        }
        ProjectTransactionOperation::MediaRemove { media_ids } => {
            if version != PROJECT_TRANSACTION_PAYLOAD_VERSION_LATEST {
                return Err(fail("media operations require payloadVersion 2".into()));
            }
            if media_ids.is_empty() || media_ids.len() > MAX_OPERATIONS {
                return Err(fail("mediaIds must contain 1..=1024 IDs".into()));
            }
            let mut ids = HashSet::new();
            for id in media_ids {
                ident(id, "mediaIds item")?;
                if !ids.insert(id) {
                    return Err(fail("mediaIds must be unique".into()));
                }
            }
        }
        ProjectTransactionOperation::SceneEditTimeline {
            scene_id,
            operations,
        } => {
            if version != PROJECT_TRANSACTION_PAYLOAD_VERSION_LATEST {
                return Err(fail("scene.edit-timeline requires payloadVersion 2".into()));
            }
            ident(scene_id, "sceneId")?;
            if operations.is_empty() || operations.len() > MAX_OPERATIONS {
                return Err(fail("operations must contain 1..=1024 operations".into()));
            }
            let raw_ops = serde_json::to_value(operations).map_err(|e| fail(e.to_string()))?;
            let command = json!({"kind":"timeline.batch","commandId":"project-transaction","expectedRevision":0,"sceneId":scene_id,"payload":{"payloadVersion":1,"operations":raw_ops}});
            if crate::parse_timeline_edit_command(&command).is_none() {
                return Err(fail("invalid timeline batch operation".into()));
            }
        }
        ProjectTransactionOperation::ProjectUpdateMetadata { updates } => {
            if updates.updated_at_ms.is_some_and(|n| n > MAX_SAFE_INTEGER) {
                return Err(fail(
                    "updatedAtMs must be a non-negative safe integer".into(),
                ));
            }
            if updates.title.is_none() && updates.updated_at_ms.is_none() {
                return Err(fail("metadata updates must be non-empty".into()));
            }
        }
    }
    Ok(())
}

pub fn execute_project_transaction(
    mut document: ProjectDocument,
    payload: &ProjectTransactionPayload,
) -> Result<ProjectTransactionExecution, ProjectTransactionRejection> {
    let raw = serde_json::to_value(&document)
        .map_err(|e| reject(None, "payload-invalid", e.to_string()))?;
    if document.revision.counter > MAX_SAFE_INTEGER {
        return Err(reject(
            None,
            "payload-invalid",
            "revision counter exceeds portable safe integer maximum",
        ));
    }
    validate_project_transaction_payload(
        &serde_json::to_value(payload)
            .map_err(|e| reject(None, "payload-invalid", e.to_string()))?,
    )?;
    let before = raw;
    let original_scenes: std::collections::HashMap<String, (Value, String)> = before["scenes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|scene| {
            Some((
                scene["sceneId"].as_str()?.to_owned(),
                (
                    scene["payload"].clone(),
                    scene["payloadHash"].as_str()?.to_owned(),
                ),
            ))
        })
        .collect();
    for (i, op) in payload.operations.iter().enumerate() {
        apply_operation(&mut document, op, i)?;
    }
    finalize(&mut document).map_err(|d| reject(None, "payload-invalid", d))?;
    for scene in &mut document.scenes {
        let unchanged = original_scenes
            .get(&scene.scene_id)
            .is_some_and(|(payload, _)| same_json(Some(payload), Some(&scene.payload)));
        if let Some((_, original_hash)) = original_scenes.get(&scene.scene_id) {
            if unchanged {
                scene.payload_hash = original_hash.clone();
                continue;
            }
        }
        if !unchanged {
            refresh_hash(scene).map_err(|e| reject(None, "payload-invalid", e))?;
        }
    }
    let after = serde_json::to_value(&document)
        .map_err(|e| reject(None, "payload-invalid", e.to_string()))?;
    let delta = make_delta(&before, &after);
    if delta.changes.is_empty() {
        Ok(ProjectTransactionExecution::Unchanged)
    } else {
        Ok(ProjectTransactionExecution::Changed { document, delta })
    }
}
fn apply_operation(
    d: &mut ProjectDocument,
    op: &ProjectTransactionOperation,
    i: usize,
) -> Result<(), ProjectTransactionRejection> {
    let fail = |reason: &str, detail: String| reject(Some(i), reason, detail);
    match op {
        ProjectTransactionOperation::SceneCreate {
            scene_id,
            main_track_id,
            name,
            is_main,
            created_at,
            updated_at,
        } => {
            if d.scenes.iter().any(|s| s.scene_id == *scene_id) {
                return Err(fail("payload-invalid", "sceneId already exists".into()));
            }
            let order = next_order(d).map_err(|e| fail("payload-invalid", e))?;
            let payload = json_scene(
                scene_id,
                main_track_id,
                name,
                *is_main,
                order,
                created_at,
                updated_at,
            );
            let reference = make_reference(scene_id, payload);
            d.scenes.push(reference);
        }
        ProjectTransactionOperation::SceneReplaceContent { scene } => {
            let existing = d.scenes.iter_mut().find(|s| s.scene_id == scene.scene_id)
                .ok_or_else(|| fail("scene-not-found", format!("scene {} not found", scene.scene_id)))?;
            if inner_scene(&existing.payload).get("isMain") != inner_scene(&scene.payload).get("isMain") {
                return Err(fail("payload-invalid", "scene replacement cannot change main-scene identity".into()));
            }
            let order = inner_scene(&existing.payload).get("order").cloned();
            let mut replacement = scene.clone();
            if let Some(order) = order {
                set_inner(&mut replacement.payload, "order", order).map_err(|e| fail("payload-invalid", e))?;
            }
            refresh_hash(&mut replacement).map_err(|e| fail("payload-invalid", e))?;
            *existing = replacement;
        }
        ProjectTransactionOperation::SceneInsert { scene } => {
            if d.scenes.iter().any(|s| s.scene_id == scene.scene_id) {
                return Ok(());
            }
            let mut s = scene.clone();
            set_inner(
                &mut s.payload,
                "order",
                json!(next_order(d).map_err(|e| fail("payload-invalid", e))?),
            )
            .map_err(|e| fail("payload-invalid", e))?;
            refresh_hash(&mut s).map_err(|e| fail("payload-invalid", e))?;
            d.scenes.push(s);
        }
        ProjectTransactionOperation::SceneRename {
            scene_id,
            name,
            updated_at,
        } => {
            let s = d
                .scenes
                .iter_mut()
                .find(|s| s.scene_id == *scene_id)
                .ok_or_else(|| fail("scene-not-found", format!("scene {scene_id} not found")))?;
            set_inner(&mut s.payload, "name", json!(name))
                .map_err(|e| fail("payload-invalid", e))?;
            set_inner(&mut s.payload, "updatedAt", json!(updated_at))
                .map_err(|e| fail("payload-invalid", e))?;
        }
        ProjectTransactionOperation::SceneRemove { scene_ids } => {
            for id in scene_ids {
                let s = d
                    .scenes
                    .iter()
                    .find(|s| s.scene_id == *id)
                    .ok_or_else(|| fail("scene-not-found", format!("scene {id} not found")))?;
                if inner_scene(&s.payload)
                    .get("isMain")
                    .and_then(Value::as_bool)
                    == Some(true)
                {
                    return Err(fail(
                        "payload-invalid",
                        format!("cannot remove main scene {id}"),
                    ));
                }
            }
            let ids: HashSet<&str> = scene_ids.iter().map(String::as_str).collect();
            d.scenes.retain(|s| !ids.contains(s.scene_id.as_str()));
            for s in &mut d.scenes {
                remove_linked_clips(s, scene_ids).map_err(|e| fail("payload-invalid", e))?;
            }
            if d.current_scene_id
                .as_deref()
                .is_some_and(|id| ids.contains(id))
            {
                d.current_scene_id = d
                    .scenes
                    .iter()
                    .find(|s| inner_scene(&s.payload)["isMain"] == true)
                    .or_else(|| d.scenes.first())
                    .map(|s| s.scene_id.clone());
            }
        }
        ProjectTransactionOperation::SceneReorder {
            from_index,
            to_index,
        } => {
            let n = d.scenes.len();
            let from = splice_index(*from_index, n);
            if from < n {
                sort_scenes(d).map_err(|e| fail("payload-invalid", e))?;
                let scene = d.scenes.remove(from);
                let destination = splice_index(*to_index, n - 1);
                d.scenes.insert(destination, scene);
                for (idx, s) in d.scenes.iter_mut().enumerate() {
                    set_inner(&mut s.payload, "order", json!(idx))
                        .map_err(|e| fail("payload-invalid", e))?;
                }
            }
        }
        ProjectTransactionOperation::SceneRepair { create_main } => {
            let first_main = d
                .scenes
                .iter()
                .find(|s| inner_scene(&s.payload)["isMain"] == true)
                .map(|s| s.scene_id.clone());
            if let Some(first) = first_main {
                for s in &mut d.scenes {
                    if s.scene_id != first && inner_scene(&s.payload)["isMain"] == true {
                        set_inner(&mut s.payload, "isMain", json!(false))
                            .map_err(|e| fail("payload-invalid", e))?;
                    }
                }
            } else {
                let c = create_main.as_ref().ok_or_else(|| {
                    fail(
                        "payload-invalid",
                        "createMain is required when no main scene exists".into(),
                    )
                })?;
                if d.scenes.iter().any(|s| s.scene_id == c.scene_id) {
                    return Err(fail(
                        "payload-invalid",
                        "createMain sceneId already exists".into(),
                    ));
                }
                let p = json_scene(
                    &c.scene_id,
                    &c.main_track_id,
                    "Main Scene",
                    true,
                    0,
                    &c.created_at,
                    &c.updated_at,
                );
                d.scenes.insert(0, make_reference(&c.scene_id, p));
            }
            sort_scenes(d).map_err(|e| fail("payload-invalid", e))?;
            for (idx, s) in d.scenes.iter_mut().enumerate() {
                set_inner(&mut s.payload, "order", json!(idx))
                    .map_err(|e| fail("payload-invalid", e))?;
            }
            if d.current_scene_id
                .as_deref()
                .map_or(true, |id| !d.scenes.iter().any(|s| s.scene_id == id))
            {
                d.current_scene_id = fallback_scene_id(d);
            }
        }
        ProjectTransactionOperation::SceneSetCurrent { scene_id } => {
            if !d.scenes.iter().any(|s| s.scene_id == *scene_id) {
                return Err(fail(
                    "scene-not-found",
                    format!("scene {scene_id} not found"),
                ));
            }
            d.current_scene_id = Some(scene_id.clone());
        }
        ProjectTransactionOperation::ProjectUpdateSettings { updates } => {
            apply_settings(d, updates).map_err(|e| fail("payload-invalid", e))?
        }
        ProjectTransactionOperation::ProjectUpdateMetadata { updates } => {
            if let Some(title) = &updates.title {
                d.metadata.title = title.clone();
            }
            if let Some(t) = updates.updated_at_ms {
                d.metadata.updated_at_ms = t;
            }
        }
        ProjectTransactionOperation::MediaImport { media } => {
            if d.media
                .iter()
                .any(|existing| existing.media_id == media.media_id)
            {
                return Err(fail("payload-invalid", "mediaId already exists".into()));
            }
            if media.metadata.get("type").and_then(Value::as_str) == Some("video") {
                if let Some(fps) = media
                    .metadata
                    .get("fps")
                    .and_then(Value::as_f64)
                    .filter(|fps| fps.is_finite() && *fps > 0.0)
                {
                    let current = f64::from(d.timeline.frame_rate_numerator)
                        / f64::from(d.timeline.frame_rate_denominator);
                    if fps > current {
                        let rate = time::FrameRate::from_media_fps(fps)
                            .map_err(|detail| fail("payload-invalid", detail))?;
                        d.timeline.frame_rate_numerator = rate.numerator;
                        d.timeline.frame_rate_denominator = rate.denominator;
                    }
                }
            }
            d.media.push(media.clone());
        }
        ProjectTransactionOperation::MediaRemove { media_ids } => {
            for id in media_ids {
                if !d.media.iter().any(|media| media.media_id == *id) {
                    return Err(fail("media-not-found", format!("media {id} not found")));
                }
            }
            let ids: HashSet<&str> = media_ids.iter().map(String::as_str).collect();
            d.media
                .retain(|media| !ids.contains(media.media_id.as_str()));
            for scene in &mut d.scenes {
                remove_media_from_scene(&mut scene.payload, &ids);
            }
        }
        ProjectTransactionOperation::SceneEditTimeline {
            scene_id,
            operations,
        } => {
            apply_timeline_edit(d, scene_id, operations).map_err(|e| fail("payload-invalid", e))?;
        }
    }
    Ok(())
}

fn remove_media_from_scene(payload: &mut Value, ids: &HashSet<&str>) {
    fn dependent(element: &Value, ids: &HashSet<&str>) -> bool {
        if element
            .get("mediaId")
            .and_then(Value::as_str)
            .is_some_and(|id| ids.contains(id))
        {
            return true;
        }
        if element.get("type").and_then(Value::as_str) != Some("template-clip") {
            return false;
        }
        if element
            .get("mediaOverrides")
            .and_then(Value::as_object)
            .is_some_and(|overrides| {
                overrides
                    .values()
                    .any(|value| value.as_str().is_some_and(|id| ids.contains(id)))
            })
        {
            return true;
        }
        element
            .get("templateScene")
            .and_then(|scene| scene.get("tracks"))
            .and_then(Value::as_object)
            .is_some_and(|tracks| {
                tracks.values().any(|group| {
                    let candidates: Vec<&Value> = match group {
                        Value::Array(values) => values.iter().collect(),
                        Value::Object(_) => vec![group],
                        _ => Vec::new(),
                    };
                    candidates.iter().any(|track| {
                        track
                            .get("elements")
                            .and_then(Value::as_array)
                            .is_some_and(|elements| {
                                elements.iter().any(|element| dependent(element, ids))
                            })
                    })
                })
            })
    }
    fn clean_track(track: &mut Value, ids: &HashSet<&str>) {
        let Some(elements) = track.get_mut("elements").and_then(Value::as_array_mut) else {
            return;
        };
        let removed: HashSet<String> = elements
            .iter()
            .filter(|element| dependent(element, ids))
            .filter_map(|element| element.get("id").and_then(Value::as_str).map(str::to_owned))
            .collect();
        elements.retain(|element| !dependent(element, ids));
        if let Some(transitions) = track.get_mut("transitions").and_then(Value::as_array_mut) {
            transitions.retain(|transition| {
                !["elementAId", "elementBId"].iter().any(|key| {
                    transition
                        .get(*key)
                        .and_then(Value::as_str)
                        .is_some_and(|id| removed.contains(id))
                })
            });
        }
    }
    let inner = if payload.get("scenePayload").is_some() {
        payload.get_mut("scenePayload")
    } else {
        Some(payload)
    };
    let Some(tracks) = inner
        .and_then(|scene| scene.get_mut("tracks"))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    for group in tracks.values_mut() {
        match group {
            Value::Array(tracks) => {
                for track in tracks {
                    clean_track(track, ids);
                }
            }
            Value::Object(_) => clean_track(group, ids),
            _ => {}
        }
    }
}

fn apply_timeline_edit(
    document: &mut ProjectDocument,
    scene_id: &str,
    operations: &[TimelineBatchOperation],
) -> Result<(), String> {
    let raw_document = serde_json::to_value(&*document).map_err(|e| e.to_string())?;
    let _scene = document
        .scenes
        .iter()
        .find(|scene| scene.scene_id == scene_id)
        .ok_or_else(|| format!("scene {scene_id} not found"))?;
    let raw_ops = serde_json::to_value(operations).map_err(|e| e.to_string())?;
    let command = json!({"kind":"timeline.batch","commandId":"project-transaction","expectedRevision":0,"sceneId":scene_id,"payload":{"payloadVersion":1,"operations":raw_ops}});
    let (edited, settings) =
        match rimecut_timeline::execute_edit_on_document(&raw_document, &command) {
            rimecut_timeline::EditExecOutcome::Applied { scene_payload, .. } => {
                (scene_payload, None)
            }
            rimecut_timeline::EditExecOutcome::AppliedWithSettings {
                scene_payload,
                project_settings,
                ..
            } => (scene_payload, Some(project_settings)),
            rimecut_timeline::EditExecOutcome::Rejected(error) => return Err(error.detail),
        };
    let related =
        rimecut_timeline::synchronize_template_scene_snapshots(&raw_document, scene_id, &edited)?;
    if let Some(target) = document
        .scenes
        .iter_mut()
        .find(|scene| scene.scene_id == scene_id)
    {
        if let Some(wrapper) = target
            .payload
            .as_object_mut()
            .filter(|wrapper| wrapper.contains_key("scenePayload"))
        {
            wrapper.insert("scenePayload".into(), edited.clone());
        } else {
            target.payload = edited.clone();
        }
    }
    for update in &related {
        if let Some(target) = document
            .scenes
            .iter_mut()
            .find(|scene| scene.scene_id == update.scene_id)
        {
            if let Some(wrapper) = target
                .payload
                .as_object_mut()
                .filter(|wrapper| wrapper.contains_key("scenePayload"))
            {
                wrapper.insert("scenePayload".into(), update.scene_payload.clone());
            } else {
                target.payload = update.scene_payload.clone();
            }
        }
    }
    let final_settings = rimecut_timeline::finalize_semantic_edit_settings(
        &raw_document,
        &command,
        scene_id,
        &edited,
        &related,
        settings.as_ref(),
    )?;
    if let Some(settings) = final_settings {
        apply_timeline_settings(document, &settings)?;
    }
    Ok(())
}

fn apply_timeline_settings(document: &mut ProjectDocument, settings: &Value) -> Result<(), String> {
    let Some(object) = settings.as_object() else {
        return Err("projectSettings must be an object".into());
    };
    let updates = SettingsUpdates {
        frame_rate_numerator: object
            .get("frameRateNumerator")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        frame_rate_denominator: object
            .get("frameRateDenominator")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        width: object
            .get("width")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        height: object
            .get("height")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        background: object.get("background").cloned(),
        canvas_size_mode: object
            .get("canvasSizeMode")
            .and_then(Value::as_str)
            .map(str::to_owned),
        last_custom_canvas_size: object.get("lastCustomCanvasSize").cloned(),
        original_canvas_size: object.get("originalCanvasSize").cloned(),
        extensions: object.get("extensions").and_then(Value::as_object).cloned(),
    };
    apply_settings(document, &updates)?;
    if let Some(duration) = object.get("durationMicroseconds").and_then(Value::as_u64) {
        document.timeline.duration_us = duration;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DocumentDeltaDirection {
    Undo,
    Redo,
}

pub fn reapply_project_document_delta(
    document: ProjectDocument,
    delta: &DocumentDelta,
    direction: DocumentDeltaDirection,
) -> Result<ProjectTransactionExecution, ProjectTransactionRejection> {
    let mut raw = serde_json::to_value(&document)
        .map_err(|e| reject(None, "history-conflict", e.to_string()))?;
    let mut seen = HashSet::new();
    if delta.changes.iter().any(|c| c.path == "/renderSettings")
        && delta
            .changes
            .iter()
            .any(|c| c.path.starts_with("/renderSettings/"))
    {
        return Err(reject(
            None,
            "history-conflict",
            "overlapping render delta paths",
        ));
    }
    let mut targets = Vec::with_capacity(delta.changes.len());
    for change in &delta.changes {
        if !seen.insert(change.path.as_str()) {
            return Err(reject(None, "history-conflict", "duplicate delta path"));
        }
        if !delta_path_allowed(&change.path) {
            return Err(reject(
                None,
                "history-conflict",
                format!("delta path is not owned: {}", change.path),
            ));
        }
        let expected = match direction {
            DocumentDeltaDirection::Undo => &change.after,
            DocumentDeltaDirection::Redo => &change.before,
        };
        let target = match direction {
            DocumentDeltaDirection::Undo => &change.before,
            DocumentDeltaDirection::Redo => &change.after,
        };
        let current = raw.pointer(&change.path);
        let matches_expected = presence_matches(current, expected);
        if !matches_expected && !annotation_path(&change.path) {
            return Err(reject(
                None,
                "history-conflict",
                format!("preimage mismatch at {}", change.path),
            ));
        }
        targets.push((change.path.clone(), target.clone(), matches_expected));
    }
    for (path, target, matches) in targets {
        if !matches && annotation_path(&path) {
            continue;
        }
        apply_presence(&mut raw, &path, &target)
            .map_err(|e| reject(None, "history-conflict", e))?;
    }
    let mut next: ProjectDocument =
        serde_json::from_value(raw).map_err(|e| reject(None, "history-conflict", e.to_string()))?;
    if next
        .current_scene_id
        .as_deref()
        .is_some_and(|id| !next.scenes.iter().any(|s| s.scene_id == id))
    {
        let preferred = delta
            .changes
            .iter()
            .find(|c| c.path == "/currentSceneId")
            .and_then(|c| match direction {
                DocumentDeltaDirection::Undo => c.before.value(),
                DocumentDeltaDirection::Redo => c.after.value(),
            })
            .and_then(Value::as_str)
            .filter(|id| next.scenes.iter().any(|s| s.scene_id == *id));
        next.current_scene_id = preferred
            .map(str::to_owned)
            .or_else(|| fallback_scene_id(&next));
    }
    validate_replay_document(&next).map_err(|e| reject(None, "history-conflict", e))?;
    let next_delta = make_delta(
        &serde_json::to_value(&document)
            .map_err(|e| reject(None, "history-conflict", e.to_string()))?,
        &serde_json::to_value(&next)
            .map_err(|e| reject(None, "history-conflict", e.to_string()))?,
    );
    if next_delta.changes.is_empty() {
        Ok(ProjectTransactionExecution::Unchanged)
    } else {
        Ok(ProjectTransactionExecution::Changed {
            document: next,
            delta: next_delta,
        })
    }
}
fn annotation_path(path: &str) -> bool {
    path == "/currentSceneId" || path == "/metadata/updatedAtMs"
}
fn delta_path_allowed(path: &str) -> bool {
    matches!(
        path,
        "/scenes"
            | "/media"
            | "/currentSceneId"
            | "/timeline/durationMicroseconds"
            | "/timeline/frameRateNumerator"
            | "/timeline/frameRateDenominator"
            | "/renderSettings"
            | "/metadata/title"
            | "/metadata/updatedAtMs"
    ) || path.strip_prefix("/renderSettings/").is_some_and(|key| {
        matches!(
            key,
            "width"
                | "height"
                | "background"
                | "canvasSizeMode"
                | "lastCustomCanvasSize"
                | "originalCanvasSize"
                | "extensions"
        )
    })
}
fn presence_matches(current: Option<&Value>, expected: &JsonPresence) -> bool {
    match (current, expected) {
        (None, JsonPresence::Absent) => true,
        (Some(value), JsonPresence::Present(expected)) => same_json(Some(value), Some(expected)),
        _ => false,
    }
}
fn apply_presence(document: &mut Value, path: &str, presence: &JsonPresence) -> Result<(), String> {
    let (parent, key) = path
        .rsplit_once('/')
        .ok_or_else(|| "invalid delta path".to_string())?;
    if parent.is_empty() {
        let object = document
            .as_object_mut()
            .ok_or_else(|| "delta root must be object".to_string())?;
        match presence {
            JsonPresence::Absent => {
                object.remove(key);
            }
            JsonPresence::Present(value) => {
                object.insert(key.to_owned(), value.clone());
            }
        }
        return Ok(());
    }
    let object = document
        .pointer_mut(parent)
        .ok_or_else(|| format!("delta parent missing: {parent}"))?
        .as_object_mut()
        .ok_or_else(|| "delta parent must be object".to_string())?;
    match presence {
        JsonPresence::Absent => {
            object.remove(key);
        }
        JsonPresence::Present(value) => {
            object.insert(key.to_owned(), value.clone());
        }
    }
    Ok(())
}
fn inner_scene(payload: &Value) -> &Value {
    payload.get("scenePayload").unwrap_or(payload)
}
fn inner_scene_mut(payload: &mut Value) -> Result<&mut Map<String, Value>, String> {
    let value = if payload.get("scenePayload").is_some() {
        payload
            .get_mut("scenePayload")
            .ok_or_else(|| "scene wrapper disappeared during mutation".to_string())?
    } else {
        payload
    };
    value
        .as_object_mut()
        .ok_or_else(|| "scene payload must be an object".into())
}
fn set_inner(payload: &mut Value, key: &str, value: Value) -> Result<(), String> {
    inner_scene_mut(payload)?.insert(key.into(), value);
    Ok(())
}
fn payload_hash(value: &Value) -> String {
    hex::encode(Sha256::digest(canonical_json_string(value).as_bytes()))
}
pub(crate) fn refresh_hash(scene: &mut ProjectSceneRef) -> Result<(), String> {
    if scene.payload.get("scenePayload").is_some() && scene.payload.get("payloadHash").is_some() {
        let hash = payload_hash(&scene.payload["scenePayload"]);
        scene
            .payload
            .as_object_mut()
            .ok_or("scene wrapper must be an object")?
            .insert("payloadHash".into(), json!(hash));
    }
    scene.payload_hash = payload_hash(&scene.payload);
    Ok(())
}
fn json_scene(
    id: &str,
    track_id: &str,
    name: &str,
    is_main: bool,
    order: i64,
    created: &str,
    updated: &str,
) -> Value {
    json!({"id":id,"name":name,"isMain":is_main,"order":order,"createdAt":created,"updatedAt":updated,"bookmarks":[],"tracks":{"main":{"id":track_id,"name":"Main Track","type":"video","elements":[],"muted":false,"hidden":false},"overlay":[],"audio":[]}})
}
fn make_reference(id: &str, payload: Value) -> ProjectSceneRef {
    ProjectSceneRef {
        scene_id: id.into(),
        owner_feature_id: TIMELINE_OWNER_FEATURE_ID.into(),
        payload_schema_version: 1,
        payload_hash: payload_hash(&payload),
        payload,
        extra: Default::default(),
    }
}
fn scene_order(scene: &ProjectSceneRef) -> Result<i64, String> {
    match inner_scene(&scene.payload).get("order") {
        None => Ok(0),
        Some(v) => safe_integer(v).ok_or_else(|| "scene order must be a safe integer".into()),
    }
}
fn next_order(d: &ProjectDocument) -> Result<i64, String> {
    let mut result = 0;
    for scene in &d.scenes {
        let order = scene_order(scene)?;
        if order >= MAX_SAFE_INTEGER as i64 {
            return Err("append scene order exceeds safe integer domain".into());
        }
        result = result.max(order + 1);
    }
    Ok(result)
}
fn sort_scenes(d: &mut ProjectDocument) -> Result<(), String> {
    let mut ordered = d
        .scenes
        .drain(..)
        .map(|scene| scene_order(&scene).map(|order| (order, scene)))
        .collect::<Result<Vec<_>, _>>()?;
    ordered.sort_by_key(|(order, _)| *order);
    d.scenes = ordered.into_iter().map(|(_, scene)| scene).collect();
    Ok(())
}
fn splice_index(index: i64, length: usize) -> usize {
    if index < 0 {
        (length as i128 + i128::from(index)).max(0) as usize
    } else {
        (index as u64).min(length as u64) as usize
    }
}
fn fallback_scene_id(d: &ProjectDocument) -> Option<String> {
    d.scenes
        .iter()
        .find(|s| inner_scene(&s.payload)["isMain"] == true)
        .or_else(|| d.scenes.first())
        .map(|s| s.scene_id.clone())
}
fn remove_linked_clips(
    scene: &mut ProjectSceneRef,
    removed_scenes: &[String],
) -> Result<(), String> {
    if inner_scene(&scene.payload)["isMain"] != true {
        return Ok(());
    }
    let inner = inner_scene_mut(&mut scene.payload)?;
    let main = inner
        .get_mut("tracks")
        .and_then(Value::as_object_mut)
        .ok_or("scene tracks must be an object")?
        .get_mut("main")
        .and_then(Value::as_object_mut)
        .ok_or("main track must be an object")?;
    let Some(elements) = main.get("elements") else {
        return Ok(());
    };
    let elements = elements
        .as_array()
        .ok_or("main track elements must be an array")?;
    let mut removed = HashSet::new();
    for e in elements {
        if e.get("type").and_then(Value::as_str) == Some("template-clip")
            && e.get("templateId")
                .and_then(Value::as_str)
                .is_some_and(|id| removed_scenes.iter().any(|s| s == id))
        {
            removed.insert(
                e.get("id")
                    .and_then(Value::as_str)
                    .ok_or("linked element id must be a string")?
                    .to_owned(),
            );
        }
    }
    if removed.is_empty() {
        return Ok(());
    }
    if let Some(transitions) = main.get("transitions") {
        let transitions = transitions
            .as_array()
            .ok_or("main track transitions must be an array")?;
        for t in transitions {
            if !t.is_object()
                || !t.get("elementAId").is_some_and(Value::is_string)
                || !t.get("elementBId").is_some_and(Value::is_string)
            {
                return Err("transition endpoints must be strings".into());
            }
        }
    }
    let elements = main
        .get_mut("elements")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "main track elements changed during transaction".to_string())?;
    elements.retain(|element| {
        !element
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| removed.contains(id))
    });
    if let Some(transitions) = main.get_mut("transitions") {
        let transitions = transitions
            .as_array_mut()
            .ok_or_else(|| "main track transitions changed during transaction".to_string())?;
        transitions.retain(|transition| {
            !transition
                .get("elementAId")
                .and_then(Value::as_str)
                .is_some_and(|id| removed.contains(id))
                && !transition
                    .get("elementBId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| removed.contains(id))
        });
    }
    Ok(())
}
fn apply_settings(d: &mut ProjectDocument, updates: &SettingsUpdates) -> Result<(), String> {
    if let Some(n) = updates.frame_rate_numerator {
        d.timeline.frame_rate_numerator = n;
    }
    if let Some(n) = updates.frame_rate_denominator {
        d.timeline.frame_rate_denominator = n;
    }
    let value = serde_json::to_value(updates).map_err(|e| e.to_string())?;
    let updates = value
        .as_object()
        .ok_or_else(|| "serialized settings updates must be an object".to_string())?;
    let render_changes: Vec<_> = updates
        .iter()
        .filter(|(key, _)| !matches!(key.as_str(), "frameRateNumerator" | "frameRateDenominator"))
        .collect();
    if render_changes.is_empty() {
        return Ok(());
    }
    let mut render = match &d.render_settings {
        Some(r) => serde_json::to_value(r).map_err(|e| e.to_string())?,
        None => json!({"width":1920,"height":1080,"background":{"type":"color","color":"#000000"}}),
    };
    for (key, value) in render_changes {
        render
            .as_object_mut()
            .ok_or_else(|| "render settings must be an object".to_string())?
            .insert(key.clone(), value.clone());
    }
    d.render_settings =
        Some(serde_json::from_value::<ProjectRenderSettings>(render).map_err(|e| e.to_string())?);
    Ok(())
}
fn finalize(d: &mut ProjectDocument) -> Result<(), String> {
    for scene in &d.scenes {
        let inner = inner_scene(&scene.payload);
        if !inner.is_object() {
            return Err("scene payload must be an object".into());
        }
        if inner.get("isMain").is_some_and(|v| !v.is_boolean()) {
            return Err("scene isMain must be boolean when present".into());
        }
    }
    d.timeline.duration_us = rimecut_timeline::project_duration_microseconds(
        d.scenes.iter().map(|scene| Ok(inner_scene(&scene.payload))),
    )?;
    Ok(())
}
fn make_delta(before: &Value, after: &Value) -> DocumentDelta {
    let mut changes = Vec::new();
    for path in [
        "/scenes",
        "/media",
        "/currentSceneId",
        "/timeline/durationMicroseconds",
        "/timeline/frameRateNumerator",
        "/timeline/frameRateDenominator",
        "/metadata/title",
        "/metadata/updatedAtMs",
    ] {
        append_change(&mut changes, path, before, after);
    }
    if before.get("renderSettings").is_none() || after.get("renderSettings").is_none() {
        append_change(&mut changes, "/renderSettings", before, after);
    } else {
        for key in [
            "width",
            "height",
            "background",
            "canvasSizeMode",
            "lastCustomCanvasSize",
            "originalCanvasSize",
            "extensions",
        ] {
            append_change(
                &mut changes,
                &format!("/renderSettings/{key}"),
                before,
                after,
            );
        }
    }
    DocumentDelta { changes }
}
fn append_change(changes: &mut Vec<DocumentChange>, path: &str, before: &Value, after: &Value) {
    let a = before.pointer(path);
    let b = after.pointer(path);
    if !same_json(a, b) {
        changes.push(DocumentChange {
            path: path.into(),
            before: a
                .cloned()
                .map(JsonPresence::present)
                .unwrap_or_else(JsonPresence::absent),
            after: b
                .cloned()
                .map(JsonPresence::present)
                .unwrap_or_else(JsonPresence::absent),
        });
    }
}
fn same_json(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => canonical_json_string(a) == canonical_json_string(b),
        _ => false,
    }
}
fn safe_integer(value: &Value) -> Option<i64> {
    let n = value.as_f64()?;
    if n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64 {
        Some(n as i64)
    } else {
        None
    }
}
fn portable_json(value: &Value) -> bool {
    match value {
        Value::Number(n) => n.as_f64().is_some_and(|n| {
            n.is_finite() && (n.fract() != 0.0 || n.abs() <= MAX_SAFE_INTEGER as f64)
        }),
        Value::String(s) => !s.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("data:")),
        Value::Array(a) => a.iter().all(portable_json),
        Value::Object(o) => o.iter().all(|(k, v)| {
            !matches!(
                k.to_ascii_lowercase().as_str(),
                "pixels"
                    | "bitmap"
                    | "rawpixels"
                    | "pixeldata"
                    | "rgba"
                    | "rgba8"
                    | "bytes"
                    | "buffer"
                    | "nativehandle"
                    | "texturehandle"
            ) && portable_json(v)
        }),
        _ => true,
    }
}
fn valid_date(s: &str) -> bool {
    let b = s.as_bytes();
    if !matches!(b.len(), 20 | 24) {
        return false;
    }
    for i in [4, 7] {
        if b[i] != b'-' {
            return false;
        }
    }
    if b[10] != b'T' || b[13] != b':' || b[16] != b':' || *b.last().unwrap() != b'Z' {
        return false;
    }
    if b.len() == 24 && (b[19] != b'.' || !b[20..23].iter().all(u8::is_ascii_digit)) {
        return false;
    }
    let part = |a: usize, z: usize| -> Option<u32> {
        if !b[a..z].iter().all(u8::is_ascii_digit) {
            return None;
        }
        std::str::from_utf8(&b[a..z]).ok()?.parse().ok()
    };
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) = (
        part(0, 4),
        part(5, 7),
        part(8, 10),
        part(11, 13),
        part(14, 16),
        part(17, 19),
    ) else {
        return false;
    };
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) {
                29
            } else {
                28
            }
        }
        _ => return false,
    };
    day > 0 && day <= days && hour < 24 && minute < 60 && second < 60
}

fn validate_replay_document(document: &ProjectDocument) -> Result<(), String> {
    if document.revision.counter > MAX_SAFE_INTEGER
        || document.timeline.duration_us > MAX_SAFE_INTEGER
        || document.metadata.updated_at_ms > MAX_SAFE_INTEGER
        || document.timeline.frame_rate_numerator == 0
        || document.timeline.frame_rate_denominator == 0
    {
        return Err("document portable counters or frame rate are invalid".into());
    }
    let mut ids = HashSet::new();
    for scene in &document.scenes {
        if scene.scene_id.is_empty() || !ids.insert(&scene.scene_id) {
            return Err("document scene ids must be nonempty and unique".into());
        }
        let inner = inner_scene(&scene.payload);
        if !inner.is_object() || inner.get("isMain").is_some_and(|v| !v.is_boolean()) {
            return Err("invalid scene metadata".into());
        }
    }
    if let Some(render) = &document.render_settings {
        if render.width == 0 || render.height == 0 || !render.background.is_object() {
            return Err("invalid render dimensions or background".into());
        }
        for size in [
            &render.original_canvas_size,
            &render.last_custom_canvas_size,
        ] {
            if size
                .as_ref()
                .and_then(Option::as_ref)
                .is_some_and(|s| s.width == 0 || s.height == 0)
            {
                return Err("invalid canvas dimensions".into());
            }
        }
    }
    Ok(())
}
