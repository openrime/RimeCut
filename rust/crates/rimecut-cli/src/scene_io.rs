//! Project-document loading + scene extraction shared by subcommands.
//!
//! The document and its opaque scene payloads are the read/persistence authority.
//! Generic queries borrow payloads; native rendering explicitly decodes its
//! supported typed evaluator schema at the operation boundary.

use std::path::Path;

use rimecut_headless::{ProjectDocument, ProjectSceneRef};
use rimecut_timeline::{raw_scene_payload, RawScene};
use serde::Serialize;

use crate::CliError;

/// Load the raw document without imposing the native evaluator's schema.
pub fn load_document(path: &str) -> Result<ProjectDocument, CliError> {
    let text = std::fs::read_to_string(Path::new(path))
        .map_err(|error| CliError::ProjectIo(format!("{path}: {error}")))?;
    rimecut_headless::parse_project_file(&text).map_err(CliError::from)
}

/// Resolve only native paths; a persisted locator does not prove readability.
pub fn native_media_path(reference: &rimecut_headless::ProjectMediaRef) -> Option<&str> {
    if let Some(source) = &reference.source {
        return (source.kind == rimecut_headless::MediaSourceKind::NativePath)
            .then_some(source.locator.as_str());
    }
    reference
        .metadata
        .get("locator")
        .and_then(serde_json::Value::as_str)
        .and_then(|locator| locator.strip_prefix("native-path:"))
}

/// Include persisted source identity even when this host cannot resolve it.
pub(crate) fn media_source_context(reference: &rimecut_headless::ProjectMediaRef) -> String {
    let locator = reference
        .source
        .as_ref()
        .map(|source| source.locator.as_str())
        .or_else(|| {
            reference
                .metadata
                .get("locator")
                .and_then(serde_json::Value::as_str)
        })
        .unwrap_or("<absent>");
    format!("mediaId={} locator={locator}", reference.media_id)
}

pub(crate) fn require_native_media_path(
    reference: &rimecut_headless::ProjectMediaRef,
) -> Result<&str, CliError> {
    native_media_path(reference).ok_or_else(|| {
        CliError::ProjectInvalid(format!(
            "{}: no resolvable native-path source",
            media_source_context(reference)
        ))
    })
}

/// Contract selection policy: current scene ID, inner `isMain`, then first.
/// The outer reference ID remains the command/query anchor even when the
/// inner payload carries a different ID.
pub fn current_scene_ref(document: &ProjectDocument) -> Result<&ProjectSceneRef, CliError> {
    if let Some(current) = document
        .current_scene_id
        .as_deref()
        .and_then(|id| document.scenes.iter().find(|s| s.scene_id == id))
    {
        return Ok(current);
    }
    for reference in &document.scenes {
        let payload = raw_scene_payload(&reference.payload).map_err(raw_read_error)?;
        if payload.get("isMain").and_then(serde_json::Value::as_bool) == Some(true) {
            return Ok(reference);
        }
    }
    document
        .scenes
        .first()
        .ok_or_else(|| CliError::ProjectInvalid("project has no scenes".into()))
}

pub(crate) fn raw_read_error(error: rimecut_timeline::TimelineError) -> CliError {
    CliError::ProjectInvalid(error.to_string())
}

/// The inspect report: everything an agent needs to address edits without
/// re-reading the raw document.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReport {
    pub project_id: String,
    pub schema_version: u32,
    pub revision: u64,
    pub scene_id: String,
    pub scene_name: String,
    pub duration_ticks: i64,
    pub duration_seconds: f64,
    pub render: RenderReport,
    pub media: Vec<MediaReport>,
    pub tracks: Vec<TrackReport>,
    pub bookmarks: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderReport {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaReport {
    pub media_id: String,
    /// Media metadata blob; carries `width`/`height`/`durationMs` keys
    /// depending on the ingest path.
    pub metadata: serde_json::Value,
    pub status: &'static str,
    pub locator: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackReport {
    pub id: String,
    #[serde(rename = "type")]
    pub track_type: String,
    pub name: String,
    /// `main` | `overlay` | `audio`.
    pub layer: &'static str,
    pub hidden: bool,
    pub elements: Vec<ElementReport>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementReport {
    pub id: String,
    #[serde(rename = "type")]
    pub element_type: String,
    pub name: String,
    /// Media references (video/image/audio sources), when any.
    pub media_id: Option<String>,
    pub start_time_ticks: i64,
    pub duration_ticks: i64,
    pub start_time_seconds: f64,
    pub duration_seconds: f64,
}

const TICKS_PER_SECOND: f64 = 120_000.0;

pub fn inspect(path: &str) -> Result<ProjectReport, CliError> {
    let document = load_document(path)?;
    let reference = current_scene_ref(&document)?;
    let scene = RawScene::from_payload(&reference.payload).map_err(raw_read_error)?;
    let scene_duration = scene.duration_ticks().map_err(raw_read_error)?;
    let (width, height) = document
        .render_settings
        .as_ref()
        .map(|settings| (settings.width, settings.height))
        .unwrap_or((1920, 1080));

    let media = document
        .media
        .iter()
        .map(|reference| MediaReport {
            media_id: reference.media_id.clone(),
            metadata: reference.metadata.clone(),
            status: if native_media_path(reference)
                .is_some_and(|path| std::fs::File::open(path).is_ok())
            {
                "resolved"
            } else {
                "missing"
            },
            locator: native_media_path(reference).map(str::to_owned),
        })
        .collect();

    let mut tracks = Vec::new();
    for track in scene.tracks().map_err(raw_read_error)? {
        let track = track.map_err(raw_read_error)?;
        let mut elements = Vec::new();
        for element in track.elements() {
            let element = element.map_err(raw_read_error)?;
            elements.push(ElementReport {
                id: element.id().to_string(),
                element_type: element.type_tag().to_string(),
                name: element.name().to_string(),
                media_id: element
                    .media_id()
                    .map_err(raw_read_error)?
                    .map(str::to_string),
                start_time_ticks: element.start_time_ticks(),
                duration_ticks: element.duration_ticks(),
                start_time_seconds: element.start_time_ticks() as f64 / TICKS_PER_SECOND,
                duration_seconds: element.duration_ticks() as f64 / TICKS_PER_SECOND,
            });
        }
        tracks.push(TrackReport {
            id: track.id().to_string(),
            track_type: track.type_tag().to_string(),
            name: track.name().to_string(),
            layer: track.layer(),
            hidden: track.hidden(),
            elements,
        });
    }

    Ok(ProjectReport {
        project_id: document.project_id.clone(),
        schema_version: document.schema_version,
        revision: document.revision.counter,
        scene_id: reference.scene_id.clone(),
        scene_name: scene.name().map_err(raw_read_error)?.to_string(),
        duration_ticks: scene_duration,
        duration_seconds: scene_duration as f64 / TICKS_PER_SECOND,
        render: RenderReport { width, height },
        media,
        tracks,
        bookmarks: scene.bookmarks().map_err(raw_read_error)?.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document_json(schema_version: u32) -> String {
        serde_json::json!({
            "projectId": "prj-schema",
            "schemaVersion": schema_version,
            "revision": { "counter": 1, "hash": "0".repeat(64) },
            "metadata": {
                "title": "Schema",
                "createdAtMs": 0,
                "updatedAtMs": 0,
                "host": { "platform": "windows", "appVersion": "0.5.0" }
            },
            "providers": {},
            "timeline": {
                "durationMicroseconds": 1_000_000,
                "frameRateNumerator": 30,
                "frameRateDenominator": 1,
                "sampleRate": 48_000,
                "channels": 2
            },
            "scenes": []
        })
        .to_string()
    }

    fn write_temp(name: &str, contents: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("rimecut-cli-scene-io-{name}.json"));
        std::fs::write(&path, contents).expect("write temp project");
        path
    }

    #[test]
    fn load_document_accepts_current_schema_version() {
        let path = write_temp("current", &document_json(2));
        let document = load_document(path.to_str().expect("utf-8 path"))
            .expect("current schema version loads");
        assert_eq!(document.schema_version, 2);
        std::fs::remove_file(path).expect("remove temp project");
    }

    #[test]
    fn load_document_rejects_future_schema_version() {
        let future = rimecut_headless::PROJECT_SCHEMA_VERSION + 1;
        let path = write_temp("future", &document_json(future));
        let error = load_document(path.to_str().expect("utf-8 path"))
            .expect_err("future schema version must be rejected");
        let message = error.to_string();
        assert!(message.contains("project-schema-outdated"), "{message}");
        assert!(
            message.contains(&format!("\"schemaVersion\":{future}")),
            "{message}"
        );
        assert!(message.contains("supportedSchemaVersion"), "{message}");
        assert!(message.contains("newer RimeCut build"), "{message}");
        std::fs::remove_file(path).expect("remove temp project");
    }
}
