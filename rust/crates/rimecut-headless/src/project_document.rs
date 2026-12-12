//! Serialised project document + provider lock, mirroring
//! `packages/api/src/headless/project-document.ts`.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectForkIdentity {
    pub project_id: String,
    pub title: String,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

/// Fork a saved canonical document without rebuilding its feature envelopes.
pub fn fork_project_document(
    mut document: ProjectDocument,
    identity: ProjectForkIdentity,
) -> Result<ProjectDocument, String> {
    if identity.project_id.is_empty() || identity.project_id == document.project_id {
        return Err("a project fork requires a different non-empty projectId".into());
    }
    if identity.created_at_ms > MAX_REVISION_COUNTER
        || identity.updated_at_ms > MAX_REVISION_COUNTER
    {
        return Err("project fork timestamps must be safe integer milliseconds".into());
    }
    // Forking is a document boundary: canonicalize authored provider
    // identities before the new revision hash is derived, so the fork never
    // reintroduces a legacy identity into an otherwise canonical document.
    crate::provider_identity::normalize_project_document(&mut document)
        .map_err(|error| error.to_string())?;
    document.project_id = identity.project_id;
    document.metadata.title = identity.title;
    document.metadata.created_at_ms = identity.created_at_ms;
    document.metadata.updated_at_ms = identity.updated_at_ms;
    document.revision.counter = 0;
    refresh_document_hash(&mut document)?;
    Ok(document)
}

pub(crate) fn refresh_document_hash(document: &mut ProjectDocument) -> Result<(), String> {
    let mut value = serde_json::to_value(&*document).map_err(|error| error.to_string())?;
    value
        .as_object_mut()
        .ok_or("invalid project document")?
        .remove("revision");
    document.revision.hash = hex::encode(Sha256::digest(
        crate::canonical_json_string(&value).as_bytes(),
    ));
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectDocumentBundle {
    #[serde(deserialize_with = "deserialize_bundle_version")]
    pub bundle_version: u32,
    pub document: ProjectDocument,
}
fn deserialize_bundle_version<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<u32, D::Error> {
    let version = u32::deserialize(deserializer)?;
    if version != 1 {
        return Err(serde::de::Error::custom(
            "unsupported project document bundle version",
        ));
    }
    Ok(version)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectDocument {
    #[serde(rename = "projectId")]
    pub project_id: String,
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    pub revision: ProjectRevision,
    pub metadata: ProjectMetadata,
    pub providers: ProviderSet,
    pub timeline: ProjectTimeline,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "renderSettings"
    )]
    pub render_settings: Option<ProjectRenderSettings>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "currentSceneId"
    )]
    pub current_scene_id: Option<String>,
    #[serde(default)]
    pub media: Vec<ProjectMediaRef>,
    pub scenes: Vec<ProjectSceneRef>,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectCanvasSize {
    pub width: u32,
    pub height: u32,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectCanvasSizeMode {
    Preset,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRenderSettings {
    pub width: u32,
    pub height: u32,
    pub background: serde_json::Value,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_canvas_size",
        rename = "originalCanvasSize"
    )]
    pub original_canvas_size: Option<Option<ProjectCanvasSize>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_canvas_size",
        rename = "lastCustomCanvasSize"
    )]
    pub last_custom_canvas_size: Option<Option<ProjectCanvasSize>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "canvasSizeMode"
    )]
    pub canvas_size_mode: Option<ProjectCanvasSizeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<BTreeMap<String, serde_json::Value>>,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

fn deserialize_optional_canvas_size<'de, D>(
    deserializer: D,
) -> Result<Option<Option<ProjectCanvasSize>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<ProjectCanvasSize>::deserialize(deserializer)?).map(Some)
}

pub(crate) const MAX_REVISION_COUNTER: u64 = 9_007_199_254_740_991;

fn deserialize_revision_counter<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let counter = u64::deserialize(deserializer)?;
    if counter > MAX_REVISION_COUNTER {
        return Err(serde::de::Error::custom(
            "revision counter exceeds portable safe integer maximum",
        ));
    }
    Ok(counter)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectRevision {
    #[serde(deserialize_with = "deserialize_revision_counter")]
    pub counter: u64,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectMetadata {
    pub title: String,
    #[serde(rename = "createdAtMs")]
    pub created_at_ms: u64,
    #[serde(rename = "updatedAtMs")]
    pub updated_at_ms: u64,
    pub host: ProjectHost,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectHost {
    pub platform: String,
    #[serde(rename = "appVersion")]
    pub app_version: String,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectTimeline {
    #[serde(rename = "durationMicroseconds")]
    pub duration_us: u64,
    #[serde(rename = "frameRateNumerator")]
    pub frame_rate_numerator: u32,
    #[serde(rename = "frameRateDenominator")]
    pub frame_rate_denominator: u32,
    #[serde(rename = "sampleRate")]
    pub sample_rate: u32,
    pub channels: u32,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSceneRef {
    #[serde(rename = "sceneId")]
    pub scene_id: String,
    #[serde(rename = "ownerFeatureId")]
    pub owner_feature_id: String,
    #[serde(rename = "payloadSchemaVersion")]
    pub payload_schema_version: u32,
    #[serde(rename = "payloadHash")]
    pub payload_hash: String,
    pub payload: serde_json::Value,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Durable locator data, not a grant to access the referenced resource.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectMediaSource {
    pub version: u32,
    pub kind: crate::MediaSourceKind,
    pub locator: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectMediaRef {
    #[serde(rename = "mediaId")]
    pub media_id: String,
    #[serde(rename = "descriptorVersion")]
    pub descriptor_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ProjectMediaSource>,
    pub metadata: serde_json::Value,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderSelection {
    #[serde(rename = "providerId")]
    pub provider_id: String,
    #[serde(rename = "capabilityVersion")]
    pub capability_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<serde_json::Value>,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

/// Capability id → `ProviderSelection`. BTreeMap keeps iteration
/// order stable so hashes based on the map are deterministic.
pub type ProviderSet = BTreeMap<String, ProviderSelection>;
