//! `.rimp` is a canonical document bundle, never a media archive.
//! Host permissions and source readability are deliberately checked by hosts.

use crate::{
    EngineError, EngineErrorCode, ProjectDocument, ProjectDocumentBundle, PROJECT_SCHEMA_VERSION,
};
use serde_json::Value;

fn invalid(message: impl Into<String>) -> EngineError {
    EngineError::new(EngineErrorCode::ProjectSchemaInvalid, message)
}

/// Accept the existing bare CLI document as well as the portable bundle.
/// Check future versions before decoding fields that this build cannot know.
pub fn parse_project_file(text: &str) -> Result<ProjectDocument, EngineError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| invalid(format!("Invalid project JSON: {error}")))?;
    let document = if value.get("bundleVersion").is_some() {
        if value.get("bundleVersion").and_then(Value::as_u64) != Some(1) {
            return Err(invalid("Unsupported project document bundle version"));
        }
        if value.as_object().is_none_or(|object| {
            object
                .keys()
                .any(|key| key != "bundleVersion" && key != "document")
        }) {
            return Err(invalid("Unknown project bundle field"));
        }
        value
            .get("document")
            .ok_or_else(|| invalid("Missing bundle document"))?
    } else {
        &value
    };
    let version = document
        .get("schemaVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| invalid("Missing or invalid project schemaVersion"))?;
    if version > u64::from(PROJECT_SCHEMA_VERSION) {
        return Err(EngineError::new(
            EngineErrorCode::ProjectSchemaOutdated,
            "Project was saved by a newer RimeCut build. Open it in a newer RimeCut build.",
        )
        .with_detail("schemaVersion", version)
        .with_detail("supportedSchemaVersion", PROJECT_SCHEMA_VERSION));
    }
    if version != u64::from(PROJECT_SCHEMA_VERSION) {
        return Err(invalid("Unsupported project document schema version"));
    }
    validate_optional_envelopes(document)?;
    reject_media_bytes(document)?;
    let mut document: ProjectDocument = serde_json::from_value(document.clone())
        .map_err(|error| invalid(format!("Invalid project document: {error}")))?;
    validate_document(&document)?;
    migrate_panorama_document(&mut document)?;
    Ok(document)
}

fn migrate_panorama_document(document: &mut ProjectDocument) -> Result<(), EngineError> {
    let aspect = document
        .render_settings
        .as_ref()
        .map_or(16.0 / 9.0, |settings| {
            settings.width as f64 / settings.height as f64
        });
    let mut changed = false;
    for scene in &mut document.scenes {
        if scene.owner_feature_id != rimecut_timeline::payload::TIMELINE_OWNER_FEATURE_ID {
            continue;
        }
        let payload = if scene.payload.get("scenePayload").is_some() {
            &mut scene.payload["scenePayload"]
        } else {
            &mut scene.payload
        };
        if rimecut_timeline::migrate_panorama_scene(payload, aspect)
            .map_err(|message| invalid(message).with_detail("sceneId", scene.scene_id.clone()))?
        {
            crate::project_transaction::refresh_hash(scene).map_err(invalid)?;
            changed = true;
        }
    }
    if changed {
        crate::project_document::refresh_document_hash(document).map_err(invalid)?;
    }
    Ok(())
}

/// Capture a cloned immutable document. Share mode deliberately removes all
/// locators (including URLs and pool IDs), not just machine-looking paths.
pub fn serialize_project_file(
    document: &ProjectDocument,
    include_locators: bool,
) -> Result<String, EngineError> {
    let mut document = document.clone();
    validate_document(&document)?;
    if !include_locators {
        for media in &mut document.media {
            media.source = None;
            // Historical CLI inputs stored locator in metadata or mediaId.
            if media.media_id.starts_with("native-path:") {
                return Err(invalid(
                    "Legacy path-based media IDs cannot be shared safely; import the media with an opaque ID first",
                ));
            }
            if let Some(metadata) = media.metadata.as_object_mut() {
                for key in [
                    "locator",
                    "path",
                    "uri",
                    "url",
                    "source",
                    "filePath",
                    "nativePath",
                ] {
                    metadata.remove(key);
                }
            }
        }
    }
    let value = serde_json::to_value(ProjectDocumentBundle {
        bundle_version: 1,
        document,
    })
    .map_err(|error| invalid(error.to_string()))?;
    reject_media_bytes(&value)?;
    if !include_locators {
        reject_private_locators(&value)?;
    }
    Ok(crate::canonical_json_string(&value))
}

// Serde Option fields also accept null; the published envelopes only allow
// null for the two remembered canvas sizes. Inspect presence before decoding.
fn validate_optional_envelopes(document: &Value) -> Result<(), EngineError> {
    for key in ["renderSettings", "currentSceneId"] {
        if document.get(key).is_some_and(Value::is_null) {
            return Err(invalid(format!("Invalid {key} envelope")));
        }
    }
    if document
        .get("renderSettings")
        .and_then(|v| v.get("canvasSizeMode"))
        .is_some_and(Value::is_null)
        || document
            .get("renderSettings")
            .and_then(|v| v.get("extensions"))
            .is_some_and(Value::is_null)
    {
        return Err(invalid("Invalid render settings envelope"));
    }
    if let Some(media) = document.get("media").and_then(Value::as_array) {
        for item in media {
            if item.get("source").is_some_and(Value::is_null) {
                return Err(invalid("Invalid media source envelope"));
            }
        }
    }
    if let Some(providers) = document.get("providers").and_then(Value::as_object) {
        for selection in providers.values() {
            if selection.get("config").is_some_and(|v| !v.is_object()) {
                return Err(invalid("Provider config must be an object"));
            }
        }
    }
    Ok(())
}

fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

// Match the published appVersion pattern, without interpreting host versions.
fn valid_app_version(version: &str) -> bool {
    let (core, suffix) = match version.find(['-', '+']) {
        Some(index) => (&version[..index], Some(&version[index + 1..])),
        None => (version, None),
    };
    let parts: Vec<_> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|part| digits(part))
        && suffix.is_none_or(|suffix| {
            !suffix.is_empty()
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        })
}

fn valid_provider_id(id: &str) -> bool {
    let parts: Vec<_> = id.split('.').collect();
    parts.len() >= 2
        && parts.iter().enumerate().all(|(index, part)| {
            !part.is_empty()
                && part.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || (index > 0 && b == b'-')
                })
        })
}

fn valid_feature_id(id: &str) -> bool {
    id.split(['.', '-']).all(|part| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}

fn validate_document(document: &ProjectDocument) -> Result<(), EngineError> {
    if document.schema_version != PROJECT_SCHEMA_VERSION
        || document.project_id.is_empty()
        || !valid_hash(&document.revision.hash)
        || document.timeline.frame_rate_numerator == 0
        || document.timeline.frame_rate_denominator == 0
        || document.timeline.sample_rate == 0
        || !(1..=32).contains(&document.timeline.channels)
    {
        return Err(invalid(
            "Invalid project identity, revision or timeline settings",
        ));
    }
    if document.revision.counter > 9_007_199_254_740_991
        || document.metadata.created_at_ms > 9_007_199_254_740_991
        || document.metadata.updated_at_ms > 9_007_199_254_740_991
    {
        return Err(invalid(
            "Project numbers exceed the portable safe integer domain",
        ));
    }
    if !["web", "macos", "windows", "linux", "ios", "android"]
        .contains(&document.metadata.host.platform.as_str())
        || !valid_app_version(&document.metadata.host.app_version)
    {
        return Err(invalid("Invalid project host envelope"));
    }
    if let Some(settings) = &document.render_settings {
        if settings.width == 0
            || settings.height == 0
            || !settings.background.is_object()
            || [
                &settings.original_canvas_size,
                &settings.last_custom_canvas_size,
            ]
            .iter()
            .filter_map(|size| size.as_ref().and_then(Option::as_ref))
            .any(|size| size.width == 0 || size.height == 0)
        {
            return Err(invalid("Invalid project render settings"));
        }
    }
    for scene in &document.scenes {
        if scene.scene_id.is_empty()
            || !valid_feature_id(&scene.owner_feature_id)
            || scene.payload_schema_version == 0
            || !valid_hash(&scene.payload_hash)
            || !scene.payload.is_object()
        {
            return Err(invalid("Invalid project scene envelope"));
        }
    }
    for (capability, selection) in &document.providers {
        let Some((body, version)) = capability.rsplit_once("/v") else {
            return Err(invalid("Invalid provider capability ID"));
        };
        let segments: Vec<_> = body.split('.').collect();
        if segments.len() < 3
            || !["feature", "compute", "media", "render", "runtime", "host"].contains(&segments[0])
            || segments.iter().any(|segment| {
                segment.is_empty()
                    || segment.starts_with('-')
                    || segment.ends_with('-')
                    || segment.contains("--")
                    || !segment
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            })
            || version.starts_with('0')
            || !digits(version)
            || !valid_provider_id(&selection.provider_id)
            || !selection
                .capability_version
                .strip_prefix('v')
                .is_some_and(digits)
            || selection
                .config
                .as_ref()
                .is_some_and(|config| !config.is_object())
        {
            return Err(invalid("Invalid provider selection"));
        }
    }
    let mut ids = std::collections::HashSet::new();
    for media in &document.media {
        if media.media_id.is_empty()
            || !ids.insert(&media.media_id)
            || media.descriptor_version == 0
            || !media.metadata.is_object()
        {
            return Err(invalid("Invalid or duplicate project media reference"));
        }
        if let Some(source) = &media.source {
            if source.version != 1
                || source.locator.trim().is_empty()
                || source.locator.contains('\0')
                || source.locator.to_ascii_lowercase().starts_with("data:")
                || source.locator.to_ascii_lowercase().starts_with("blob:")
                || !valid_locator(source.kind, &source.locator)
            {
                return Err(invalid(format!(
                    "Invalid source for media {}",
                    media.media_id
                )));
            }
        }
    }
    Ok(())
}

fn reject_private_locators(value: &Value) -> Result<(), EngineError> {
    match value {
        Value::String(text) => {
            let lower = text.to_ascii_lowercase();
            let drive_path = text.as_bytes().get(1) == Some(&b':')
                && text.as_bytes().first().is_some_and(u8::is_ascii_alphabetic);
            if valid_locator(crate::MediaSourceKind::NativePath, text)
                || drive_path
                || lower.starts_with("file:")
                || lower.starts_with("content:")
            {
                return Err(invalid(
                    "Share export contains a private path/URI in opaque data; remove it or export with local locators enabled",
                ));
            }
        }
        Value::Object(object) => {
            for child in object.values() {
                reject_private_locators(child)?;
            }
        }
        Value::Array(values) => {
            for child in values {
                reject_private_locators(child)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn valid_locator(kind: crate::MediaSourceKind, locator: &str) -> bool {
    match kind {
        crate::MediaSourceKind::NativePath => {
            locator.starts_with('/')
                || locator.starts_with("\\\\")
                || (locator
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphabetic)
                    && locator.as_bytes().get(1) == Some(&b':')
                    && locator
                        .as_bytes()
                        .get(2)
                        .is_some_and(|b| *b == b'/' || *b == b'\\'))
        }
        crate::MediaSourceKind::ContentUri => locator.starts_with("content://"),
        crate::MediaSourceKind::RemoteUrl => locator.starts_with("https://"),
        crate::MediaSourceKind::Pool | crate::MediaSourceKind::AppContainerPath => true,
    }
}

// Binary media is prohibited everywhere, including opaque payloads. Ordinary
// JSON extension/config data remains opaque; do not whitelist vendor keys.
fn reject_media_bytes(value: &Value) -> Result<(), EngineError> {
    match value {
        Value::String(text)
            if text.to_ascii_lowercase().starts_with("data:")
                || text.to_ascii_lowercase().starts_with("blob:") =>
        {
            return Err(invalid("Data/blob URLs cannot enter a project file"));
        }
        Value::Object(object) => {
            for (key, value) in object {
                if [
                    "bytes",
                    "pixels",
                    "bitmap",
                    "rawpixels",
                    "pixeldata",
                    "rgba",
                    "rgba8",
                    "base64",
                    "arraybuffer",
                ]
                .contains(&key.to_ascii_lowercase().as_str())
                {
                    return Err(invalid(format!(
                        "Binary field cannot enter a project file: {key}"
                    )));
                }
                reject_media_bytes(value)?;
            }
        }
        Value::Array(values) => {
            for value in values {
                reject_media_bytes(value)?;
            }
        }
        _ => {}
    }
    Ok(())
}
