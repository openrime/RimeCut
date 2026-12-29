//! Raw, lossless scene evaluation and final composition for every host.
//!
//! Resource requests contain no device handles. Nested scenes remain offscreen
//! groups: flattening a rotated child through nonuniform parent scale loses
//! shear, group opacity, clipping and scene-effect boundaries.

use compositor::{
    BlendMode, CanvasClearDescriptor, FrameDescriptor, FrameItemDescriptor, LayerDescriptor,
    LayerMaskDescriptor, MotionGaugeDescriptor, QuadTransformDescriptor, TransitionDescriptor,
};
use effects::{gaussian_blur_passes, resolve_builtin_passes, EffectPass, UniformValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

use crate::{resolve::resolve_scene_state_with_geometry_and_sources, FrameBuildError, MediaTime};

fn one() -> f64 {
    1.0
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneFrameRequest {
    pub payload: Value,
    pub time: MediaTime,
    pub width: u32,
    pub height: u32,
    #[serde(default = "one")]
    pub position_scale: f64,
    #[serde(default)]
    pub background: Option<Value>,
    #[serde(default)]
    pub media: HashMap<String, SceneFrameMedia>,
    #[serde(default)]
    pub contributions: Value,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneFrameMedia {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub rotation: f64,
}

impl SceneFrameMedia {
    /// Normalize portable media metadata dimensions into the coded-axis space
    /// required by `SceneFrameRequest`.
    ///
    /// Persisted Web metadata uses display axes (`dimensionSpace` absent or
    /// `"display"`), whereas verified native probes store `"coded"`.
    /// Quarter-turn (`90°` / `270°`, normalized modulo `360°`) display
    /// dimensions swap once on entry, matching `scene-frame-host.ts`.
    pub fn from_portable_metadata(
        width: u32,
        height: u32,
        rotation: f64,
        dimension_space: Option<&str>,
    ) -> Self {
        let rotation = if rotation.is_finite() { rotation } else { 0.0 };
        let normalized = ((rotation % 360.0) + 360.0) % 360.0;
        let is_quarter_turn = (normalized - 90.0).abs() < 1e-6 || (normalized - 270.0).abs() < 1e-6;
        let (width, height) = if dimension_space != Some("coded") && is_quarter_turn {
            (height, width)
        } else {
            (width, height)
        };
        Self {
            width: width.max(1),
            height: height.max(1),
            rotation: if normalized == 0.0 { 0.0 } else { normalized },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneFrameTexture {
    pub id: String,
    pub kind: String,
    pub occurrence_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_time: Option<Value>,
    pub local_time: MediaTime,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub params: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipe: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene: Option<Box<SceneFrameOutput>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneFrameDiagnostic {
    pub code: String,
    pub message: String,
    pub occurrence_id: String,
    pub raw: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SceneFrameOutput {
    pub frame: FrameDescriptor,
    pub textures: Vec<SceneFrameTexture>,
    pub diagnostics: Vec<SceneFrameDiagnostic>,
    pub audio: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneFrameMetadataEntry {
    pub occurrence_id: String,
    pub track_id: String,
    pub element_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub local_time: MediaTime,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_time: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion_source_occurrence_id: Option<String>,
    pub params: Value,
    pub effect_params: Value,
    pub mask_params: Value,
    pub quad: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition: Option<Value>,
    /// External assets referenced by built-in passes (for example LUT files).
    /// Hosts materialize these and pass them back as `auxTextures`
    /// contributions; the pass math stays in the effects crate.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effect_aux_textures: Vec<effects::BuiltinAuxTexture>,
    pub raw: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneFrameMetadata {
    pub entries: Vec<SceneFrameMetadataEntry>,
    pub audio: Vec<Value>,
    pub diagnostics: Vec<SceneFrameDiagnostic>,
}

fn invalid(reason: impl Into<String>) -> FrameBuildError {
    FrameBuildError::InvalidScene {
        reason: reason.into(),
    }
}
fn object<'a>(value: &'a Value, anchor: &str) -> Result<&'a Map<String, Value>, FrameBuildError> {
    value
        .as_object()
        .ok_or_else(|| invalid(format!("{anchor} must be an object")))
}
fn number(value: Option<&Value>, default: f64) -> f64 {
    value
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .unwrap_or(default)
}
fn string<'a>(value: Option<&'a Value>, default: &'a str) -> &'a str {
    value.and_then(Value::as_str).unwrap_or(default)
}
fn scene(payload: &Value) -> &Value {
    let payload = payload.get("scenePayload").unwrap_or(payload);
    payload.get("payload").unwrap_or(payload)
}
fn occurrence(prefix: &str, track: &str, element: &str) -> String {
    let escape = |part: &str| part.replace('~', "~0").replace('/', "~1");
    format!(
        "{prefix}{}{}/{}",
        if prefix.is_empty() { "" } else { "/" },
        escape(track),
        escape(element)
    )
}
fn diagnostic(
    code: &str,
    message: impl Into<String>,
    occurrence_id: &str,
    raw: &Value,
) -> SceneFrameDiagnostic {
    SceneFrameDiagnostic {
        code: code.into(),
        message: message.into(),
        occurrence_id: occurrence_id.into(),
        raw: raw.clone(),
    }
}
fn compatible(track: &str, kind: &str) -> bool {
    match track {
        "video" => matches!(kind, "video" | "image" | "template-clip"),
        "text" => kind == "text",
        "graphic" => matches!(kind, "graphic" | "sticker" | "gauge"),
        "effect" => kind == "effect",
        "audio" => kind == "audio",
        _ => false,
    }
}

/// Isolate unavailable extension types without sanitizing fields on supported
/// elements. The authoritative document is never changed by frame evaluation.
fn prepared_payload(
    payload: &Value,
    prefix: &str,
    diagnostics: &mut Vec<SceneFrameDiagnostic>,
) -> Result<Value, FrameBuildError> {
    let mut payload = scene(payload).clone();
    let tracks = payload
        .get_mut("tracks")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| invalid("scene.tracks must be an object"))?;
    for group in ["overlay", "audio"] {
        if let Some(values) = tracks.get_mut(group).and_then(Value::as_array_mut) {
            values.retain(|track| {
                let kind = string(track.get("type"), "");
                let valid = matches!(kind, "video" | "text" | "graphic" | "effect")
                    || (group == "audio" && kind == "audio");
                if !valid {
                    diagnostics.push(diagnostic(
                        "unsupported-track",
                        format!("Unavailable track type {kind}"),
                        &occurrence(prefix, string(track.get("id"), "unknown"), ""),
                        track,
                    ));
                }
                valid
            });
        }
    }
    let mut all_tracks = Vec::new();
    for (section, value) in tracks.iter_mut() {
        if section == "main" {
            all_tracks.push(value);
        } else if let Some(values) = value.as_array_mut() {
            all_tracks.extend(values);
        }
    }
    for track in all_tracks {
        let track_id = string(track.get("id"), "main").to_owned();
        let track_kind = string(track.get("type"), "video").to_owned();
        if let Some(elements) = track.get_mut("elements").and_then(Value::as_array_mut) {
            elements.retain(|element| {
                let kind = string(element.get("type"), "");
                let valid = compatible(&track_kind, kind);
                if !valid {
                    diagnostics.push(diagnostic(
                        "unsupported-element",
                        format!("Unavailable {kind} element on {track_kind} track"),
                        &occurrence(prefix, &track_id, string(element.get("id"), "unknown")),
                        element,
                    ));
                }
                valid
            });
        }
    }
    Ok(payload)
}

fn raw_elements<'a>(payload: &'a Value) -> HashMap<(String, String), &'a Value> {
    let mut result = HashMap::new();
    if let Some(tracks) = payload.get("tracks").and_then(Value::as_object) {
        let mut visit = |track: &'a Value| {
            let track_id = string(track.get("id"), "main");
            if let Some(elements) = track.get("elements").and_then(Value::as_array) {
                for element in elements {
                    result.insert(
                        (
                            track_id.to_owned(),
                            string(element.get("id"), "unknown").to_owned(),
                        ),
                        element,
                    );
                }
            }
        };
        if let Some(main) = tracks.get("main") {
            visit(main);
        }
        for section in ["overlay", "audio"] {
            if let Some(values) = tracks.get(section).and_then(Value::as_array) {
                for track in values {
                    visit(track);
                }
            }
        }
    }
    result
}

fn resolve_state(
    request: &SceneFrameRequest,
    payload: &Value,
    time: MediaTime,
    element_source_dims: Option<&HashMap<String, HashMap<String, (f64, f64)>>>,
) -> Result<Value, FrameBuildError> {
    if request.width == 0 || request.height == 0 {
        return Err(FrameBuildError::InvalidCanvasSize {
            width: request.width,
            height: request.height,
        });
    }
    if !request.position_scale.is_finite() || request.position_scale <= 0.0 {
        return Err(invalid("positionScale must be positive and finite"));
    }
    let dimensions = request
        .media
        .iter()
        .map(|(id, media)| (id.clone(), (media.width as f64, media.height as f64)))
        .collect();
    let rotations = request
        .media
        .iter()
        .map(|(id, media)| (id.clone(), media.rotation))
        .collect();
    resolve_scene_state_with_geometry_and_sources(
        payload,
        time,
        request.width as f64,
        request.height as f64,
        request.position_scale,
        Some(&dimensions),
        Some(&rotations),
        element_source_dims,
    )
    .map_err(invalid)
}

/// Host-contributed source dimensions for the elements of one scene level.
///
/// `intrinsic` mirrors the rasterized gauge/sticker bitmap size; `geometry`
/// additionally maps non-capture pre-transform sources to the `width x height`
/// canvas the compositor produces, so contain-fit and masks stay aligned.
#[derive(Default)]
struct SourceOverrides {
    intrinsic: HashMap<String, HashMap<String, (f64, f64)>>,
    geometry: HashMap<String, HashMap<String, (f64, f64)>>,
}

fn size_contribution(value: &Value) -> Option<(f64, f64)> {
    let size = value.as_object()?;
    let width = size.get("width")?.as_f64()?;
    let height = size.get("height")?.as_f64()?;
    (width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0)
        .then_some((width, height))
}

fn source_overrides(
    request: &SceneFrameRequest,
    payload: &Value,
    prefix: &str,
) -> Result<SourceOverrides, FrameBuildError> {
    let mut overrides = SourceOverrides::default();
    for ((track, element), _) in raw_elements(payload) {
        let occurrence_id = occurrence(prefix, &track, &element);
        let Some(contribution) = contribution(request, &occurrence_id) else {
            continue;
        };
        if let Some(size) = contribution.get("intrinsicSize") {
            let size = size_contribution(size).ok_or_else(|| {
                invalid(format!(
                    "intrinsicSize for {occurrence_id} must be a positive finite {{width, height}}"
                ))
            })?;
            overrides
                .intrinsic
                .entry(track.clone())
                .or_default()
                .insert(element.clone(), size);
            overrides
                .geometry
                .entry(track.clone())
                .or_default()
                .insert(element.clone(), size);
        }
        let Some(passes) = contribution.get("preTransformPasses") else {
            continue;
        };
        let passes: Vec<EffectPass> = serde_json::from_value(passes.clone()).map_err(|error| {
            invalid(format!(
                "Invalid preTransformPasses contribution for {occurrence_id}: {error}"
            ))
        })?;
        // Capture-only taps read the untouched source. Any other pass outputs a
        // frame-sized canvas, which is what the layer quad must map.
        if passes.iter().any(|pass| !pass.capture_only) {
            overrides
                .geometry
                .entry(track)
                .or_default()
                .insert(element, (request.width as f64, request.height as f64));
        }
    }
    Ok(overrides)
}

fn has_enabled_effects(source: &Value) -> bool {
    source
        .get("effects")
        .and_then(Value::as_array)
        .is_some_and(|effects| {
            effects.iter().any(|effect| {
                effect
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
                    && effect
                        .get("type")
                        .and_then(Value::as_str)
                        .is_some_and(|kind| !kind.is_empty())
            })
        })
}

enum BuiltinEffectGroups {
    /// The element carries no enabled effects.
    NotApplicable,
    /// Every enabled effect is a built-in and was evaluated, even when some
    /// effect legitimately produced zero passes.
    Handled(Vec<Vec<EffectPass>>),
    /// At least one enabled effect is plugin-owned or unknown.
    Missing,
}

/// Evaluate the shared built-in effect registry for one resolved entry.
///
/// Effect elements carry one static parameter set; clip effects use the
/// resolver's sampled `effectParams[effectId]` and fall back to authored
/// `effect.params`, matching the previous host semantics.
fn builtin_effect_groups(
    kind: &str,
    source: &Value,
    entry: &Value,
    width: f64,
    height: f64,
) -> BuiltinEffectGroups {
    if kind == "effect" {
        let Some(effect_type) = source
            .get("effectType")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            return BuiltinEffectGroups::Missing;
        };
        let params = entry
            .get("params")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        return match resolve_builtin_passes(effect_type, &params, width, height) {
            Some(passes) if passes.is_empty() => BuiltinEffectGroups::Handled(Vec::new()),
            Some(passes) => BuiltinEffectGroups::Handled(vec![passes]),
            None => BuiltinEffectGroups::Missing,
        };
    }
    let Some(authored) = source.get("effects").and_then(Value::as_array) else {
        return BuiltinEffectGroups::NotApplicable;
    };
    let sampled = entry.get("effectParams").and_then(Value::as_object);
    let mut groups = Vec::new();
    let mut any = false;
    for effect in authored {
        if effect.get("enabled").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let Some(effect_type) = effect
            .get("type")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        any = true;
        let params = effect
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| sampled.and_then(|values| values.get(id)))
            .and_then(Value::as_object)
            .or_else(|| effect.get("params").and_then(Value::as_object));
        let empty;
        let params = match params {
            Some(params) => params,
            None => {
                empty = Map::new();
                &empty
            }
        };
        match resolve_builtin_passes(effect_type, params, width, height) {
            Some(passes) if !passes.is_empty() => groups.push(passes),
            Some(_) => {}
            None => return BuiltinEffectGroups::Missing,
        }
    }
    if any {
        BuiltinEffectGroups::Handled(groups)
    } else {
        BuiltinEffectGroups::NotApplicable
    }
}

/// Built-in auxiliary assets for one resolved entry, independent of whether
/// the host eventually supplies provider passes. Mirrors the effect selection
/// used by `builtin_effect_groups`.
fn builtin_effect_aux_textures(
    kind: &str,
    source: &Value,
    entry: &Value,
) -> Vec<effects::BuiltinAuxTexture> {
    if kind == "effect" {
        let Some(effect_type) = source.get("effectType").and_then(Value::as_str) else {
            return Vec::new();
        };
        let params = entry
            .get("params")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        return effects::builtin_aux_textures(effect_type, &params);
    }
    let Some(authored) = source.get("effects").and_then(Value::as_array) else {
        return Vec::new();
    };
    let sampled = entry.get("effectParams").and_then(Value::as_object);
    let mut aux = Vec::new();
    for effect in authored {
        if effect.get("enabled").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let Some(effect_type) = effect.get("type").and_then(Value::as_str) else {
            continue;
        };
        let params = effect
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| sampled.and_then(|values| values.get(id)))
            .and_then(Value::as_object)
            .or_else(|| effect.get("params").and_then(Value::as_object));
        let empty;
        let params = match params {
            Some(params) => params,
            None => {
                empty = Map::new();
                &empty
            }
        };
        aux.extend(effects::builtin_aux_textures(effect_type, params));
    }
    aux
}

fn apply_template_overrides(payload: &Value, clip: &Value) -> Result<Value, FrameBuildError> {
    let mut payload = scene(payload).clone();
    let texts = clip.get("textOverrides").and_then(Value::as_object);
    let media = clip.get("mediaOverrides").and_then(Value::as_object);
    let trims = clip
        .get("mediaTrimStartOverrides")
        .and_then(Value::as_object);
    let tracks = payload
        .get_mut("tracks")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| invalid("template scene tracks must be an object"))?;
    for (section, value) in tracks.iter_mut() {
        let tracks: Vec<&mut Value> = if section == "main" {
            vec![value]
        } else {
            value
                .as_array_mut()
                .map(|values| values.iter_mut().collect())
                .unwrap_or_default()
        };
        for track in tracks {
            if let Some(elements) = track.get_mut("elements").and_then(Value::as_array_mut) {
                for element in elements {
                    let id = string(element.get("id"), "").to_owned();
                    let kind = string(element.get("type"), "");
                    if kind == "text" {
                        if let Some(content) = texts.and_then(|values| values.get(&id)) {
                            element["params"]["content"] = content.clone();
                        }
                    } else if matches!(kind, "video" | "image") {
                        if let Some(media_id) = media.and_then(|values| values.get(&id)) {
                            element["mediaId"] = media_id.clone();
                        }
                        if let Some(trim) = trims.and_then(|values| values.get(&id)) {
                            element["trimStart"] = trim.clone();
                        }
                    }
                }
            }
        }
    }
    if let Some(main_media) = media.and_then(|values| values.get("__main_media__")) {
        if let Some(elements) = tracks
            .get_mut("main")
            .and_then(|track| track.get_mut("elements"))
            .and_then(Value::as_array_mut)
        {
            if !elements
                .iter()
                .any(|element| matches!(string(element.get("type"), ""), "video" | "image"))
            {
                let duration = elements
                    .iter()
                    .map(|element| {
                        element
                            .get("startTime")
                            .and_then(Value::as_i64)
                            .unwrap_or(0)
                            .saturating_add(
                                element.get("duration").and_then(Value::as_i64).unwrap_or(0),
                            )
                    })
                    .max()
                    .unwrap_or(120_000)
                    .max(1);
                elements.insert(0, json!({"id":"__main_media__", "type":"video", "mediaId":main_media,
                    "name":"Media", "startTime":0, "duration":duration, "trimStart":trims.and_then(|values| values.get("__main_media__")).cloned().unwrap_or(json!(0)), "trimEnd":0, "params":{}}));
            }
        }
    }
    Ok(payload)
}

/// Authored video source occurrence identity, independent of the active tick.
///
/// `instanceKey` is exactly the frame owner's qualified occurrence id, so two
/// clips (or two template occurrences) that reuse an element id never share a
/// decoder, and a resource owner can key decode lifetimes by occurrence.
/// `trackId`/`elementId`/`parentOccurrenceId` expose the raw authorship the
/// key was derived from, so hosts resolve a decoder key from timeline element
/// ids without reimplementing occurrence qualification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneVideoInstance {
    pub media_id: String,
    pub instance_key: String,
    /// Qualified occurrence of the enclosing template clip; empty at the root
    /// scene.
    pub parent_occurrence_id: String,
    pub track_id: String,
    pub element_id: String,
}

/// Inventory every authored video source in a raw scene (all tracks of the
/// scene and, recursively, of each template-clip child after overrides).
///
/// This is a resource inventory, not a frame: it never consults the resolver,
/// so clips outside the requested tick still own their decoder. Overrides go
/// through the same `apply_template_overrides` traversal as
/// `build_scene_frame`, which keeps `mediaOverrides` and the synthesized
/// `__main_media__` clip aligned with the frame owner.
pub fn collect_scene_video_instances(
    payload: &Value,
) -> Result<Vec<SceneVideoInstance>, FrameBuildError> {
    let mut instances = Vec::new();
    let mut identities = HashSet::new();
    collect_video_instances(scene(payload), "", 0, &mut instances, &mut identities)?;
    Ok(instances)
}

fn collect_video_instances(
    payload: &Value,
    prefix: &str,
    depth: usize,
    instances: &mut Vec<SceneVideoInstance>,
    identities: &mut HashSet<String>,
) -> Result<(), FrameBuildError> {
    if depth > 32 {
        return Err(invalid("template nesting exceeds 32 levels"));
    }
    let tracks = payload
        .get("tracks")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("scene.tracks must be an object"))?;
    let mut ordered: Vec<&Value> = Vec::new();
    if let Some(main) = tracks.get("main") {
        ordered.push(main);
    }
    if let Some(overlay) = tracks.get("overlay").and_then(Value::as_array) {
        ordered.extend(overlay.iter());
    }
    for track in ordered {
        let track_id = string(track.get("id"), "main").to_owned();
        let track_kind = string(track.get("type"), "video").to_owned();
        if !compatible(&track_kind, "video") {
            continue;
        }
        let Some(elements) = track.get("elements").and_then(Value::as_array) else {
            continue;
        };
        for element in elements {
            let element_id = string(element.get("id"), "unknown");
            let occurrence_id = occurrence(prefix, &track_id, element_id);
            match string(element.get("type"), "") {
                "video" => {
                    let media_id = element
                        .get("mediaId")
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty());
                    let Some(media_id) = media_id else { continue };
                    if !identities.insert(occurrence_id.clone()) {
                        return Err(invalid(format!(
                            "duplicate video instance identity {occurrence_id}"
                        )));
                    }
                    instances.push(SceneVideoInstance {
                        media_id: media_id.to_owned(),
                        instance_key: occurrence_id,
                        parent_occurrence_id: prefix.to_owned(),
                        track_id: track_id.clone(),
                        element_id: element_id.to_owned(),
                    });
                }
                "template-clip" => {
                    let child = element
                        .get("templateScene")
                        .ok_or_else(|| invalid(format!("Template {occurrence_id} has no scene")))?;
                    let child = apply_template_overrides(child, element)?;
                    collect_video_instances(
                        &child,
                        &occurrence_id,
                        depth + 1,
                        instances,
                        identities,
                    )?;
                }
                _ => {}
            }
        }
    }
    Ok(())
}

fn template_time(entry: &Value, source: &Value, time: MediaTime) -> MediaTime {
    time.saturating_sub(entry.get("timeOffset").and_then(Value::as_i64).unwrap_or(0))
        .max(0)
        .saturating_add(source.get("trimStart").and_then(Value::as_i64).unwrap_or(0))
}
fn active_entries(state: &Value) -> Result<impl Iterator<Item = &Value>, FrameBuildError> {
    Ok(state
        .get("video")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("resolver video output missing"))?
        .iter()
        .filter(|entry| {
            entry
                .get("active")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        }))
}
fn is_motion_gauge(kind: &str, source: &Value) -> bool {
    kind == "gauge"
        && matches!(
            source.get("gaugeId").and_then(Value::as_str),
            Some("motion-attitude" | "motion-relative")
        )
}
fn qualify_audio(audio: &Value, prefix: &str) -> Value {
    let mut audio = audio.clone();
    let id = occurrence(
        prefix,
        string(audio.get("trackId"), "audio"),
        string(audio.get("elementId"), "unknown"),
    );
    if let Some(map) = audio.as_object_mut() {
        map.insert("occurrenceId".into(), Value::String(id));
    }
    audio
}

pub fn resolve_scene_frame_metadata(
    request: &SceneFrameRequest,
) -> Result<SceneFrameMetadata, FrameBuildError> {
    let mut output = SceneFrameMetadata {
        entries: Vec::new(),
        audio: Vec::new(),
        diagnostics: Vec::new(),
    };
    metadata_recursive(request, &request.payload, request.time, "", 0, &mut output)?;
    Ok(output)
}
fn metadata_recursive(
    request: &SceneFrameRequest,
    payload: &Value,
    time: MediaTime,
    prefix: &str,
    depth: usize,
    output: &mut SceneFrameMetadata,
) -> Result<(), FrameBuildError> {
    if depth > 32 {
        return Err(invalid("template nesting exceeds 32 levels"));
    }
    let payload = prepared_payload(payload, prefix, &mut output.diagnostics)?;
    let raw = raw_elements(&payload);
    let overrides = source_overrides(request, &payload, prefix)?;
    let state = resolve_state(request, &payload, time, Some(&overrides.geometry))?;
    if let Some(audio) = state.get("audio").and_then(Value::as_array) {
        output
            .audio
            .extend(audio.iter().map(|entry| qualify_audio(entry, prefix)));
    }
    for entry in active_entries(&state)? {
        let track = string(entry.get("trackId"), "main");
        let id = string(entry.get("elementId"), "unknown");
        let source = raw
            .get(&(track.to_owned(), id.to_owned()))
            .copied()
            .ok_or_else(|| invalid("resolver entry has no raw element"))?;
        let occurrence_id = occurrence(prefix, track, id);
        let kind = string(entry.get("type"), "graphic");
        let motion_source_occurrence_id = if is_motion_gauge(kind, source) {
            match source.get("sourceElementId").and_then(Value::as_str) {
                Some(source_id) => active_entries(&state)?
                    .find(|candidate| {
                        candidate.get("type").and_then(Value::as_str) == Some("video")
                            && candidate.get("elementId").and_then(Value::as_str) == Some(source_id)
                    })
                    .map(|candidate| {
                        occurrence(prefix, string(candidate.get("trackId"), "main"), source_id)
                    }),
                None => None,
            }
        } else {
            None
        };
        let transition = entry.get("transition").map(|transition| {
            let mut transition = transition.clone();
            let contribution_key = format!(
                "transition:{}",
                occurrence(prefix, track, string(transition.get("id"), ""))
            );
            if let Some(fields) = transition.as_object_mut() {
                fields.insert("occurrenceId".into(), Value::String(contribution_key));
            }
            transition
        });
        output.entries.push(SceneFrameMetadataEntry {
            occurrence_id: occurrence_id.clone(),
            track_id: track.to_owned(),
            element_id: id.to_owned(),
            kind: kind.to_owned(),
            local_time: entry.get("localTime").and_then(Value::as_i64).unwrap_or(0),
            source_time: entry.get("sourceTime").cloned(),
            motion_source_occurrence_id,
            params: entry.get("params").cloned().unwrap_or(json!({})),
            effect_params: entry.get("effectParams").cloned().unwrap_or(json!({})),
            mask_params: entry.get("maskParams").cloned().unwrap_or(json!({})),
            quad: entry.get("quad").cloned().unwrap_or(Value::Null),
            raw: source.clone(),
            effect_aux_textures: builtin_effect_aux_textures(kind, source, entry),
            transition,
        });
        if kind == "template-clip" {
            let child = source
                .get("templateScene")
                .ok_or_else(|| invalid(format!("Template {occurrence_id} has no scene")))?;
            let child = apply_template_overrides(child, source)?;
            metadata_recursive(
                request,
                &child,
                template_time(entry, source, time),
                &occurrence_id,
                depth + 1,
                output,
            )?;
        }
    }
    Ok(())
}

fn full_canvas(request: &SceneFrameRequest) -> QuadTransformDescriptor {
    QuadTransformDescriptor {
        center_x: request.width as f32 / 2.0,
        center_y: request.height as f32 / 2.0,
        width: request.width as f32,
        height: request.height as f32,
        rotation_degrees: 0.0,
        flip_x: false,
        flip_y: false,
    }
}
fn quad(
    entry: &Value,
    request: &SceneFrameRequest,
) -> Result<QuadTransformDescriptor, FrameBuildError> {
    let quad = object(entry.get("quad").unwrap_or(&Value::Null), "quad")?;
    Ok(QuadTransformDescriptor {
        center_x: number(quad.get("centerX"), request.width as f64 / 2.0) as f32,
        center_y: number(quad.get("centerY"), request.height as f64 / 2.0) as f32,
        width: number(quad.get("width"), request.width as f64) as f32,
        height: number(quad.get("height"), request.height as f64) as f32,
        rotation_degrees: number(quad.get("rotationDegrees"), 0.0) as f32,
        flip_x: quad.get("flipX").and_then(Value::as_bool).unwrap_or(false),
        flip_y: quad.get("flipY").and_then(Value::as_bool).unwrap_or(false),
    })
}
fn blend_mode(value: &str) -> BlendMode {
    match value {
        "multiply" => BlendMode::Multiply,
        "screen" => BlendMode::Screen,
        "plus-lighter" => BlendMode::PlusLighter,
        "overlay" => BlendMode::Overlay,
        "darken" => BlendMode::Darken,
        "lighten" => BlendMode::Lighten,
        "color-dodge" => BlendMode::ColorDodge,
        "color-burn" => BlendMode::ColorBurn,
        "hard-light" => BlendMode::HardLight,
        "soft-light" => BlendMode::SoftLight,
        "difference" => BlendMode::Difference,
        "exclusion" => BlendMode::Exclusion,
        "hue" => BlendMode::Hue,
        "saturation" => BlendMode::Saturation,
        "color" => BlendMode::Color,
        "luminosity" => BlendMode::Luminosity,
        _ => BlendMode::Normal,
    }
}
fn contribution<'a>(
    request: &'a SceneFrameRequest,
    occurrence: &str,
) -> Option<&'a Map<String, Value>> {
    request.contributions.get(occurrence)?.as_object()
}
fn decode_contribution<T: serde::de::DeserializeOwned + Default>(
    contribution: Option<&Map<String, Value>>,
    key: &str,
    occurrence: &str,
) -> Result<T, FrameBuildError> {
    contribution
        .and_then(|value| value.get(key))
        .map(|value| {
            serde_json::from_value(value.clone()).map_err(|error| {
                invalid(format!(
                    "Invalid {key} contribution for {occurrence}: {error}"
                ))
            })
        })
        .unwrap_or_else(|| Ok(T::default()))
}
fn texture(
    id: String,
    kind: &str,
    occurrence: &str,
    width: u32,
    height: u32,
    local_time: MediaTime,
) -> SceneFrameTexture {
    SceneFrameTexture {
        id,
        kind: kind.into(),
        occurrence_id: occurrence.into(),
        media_id: None,
        source_time: None,
        local_time,
        width,
        height,
        params: Map::new(),
        recipe: None,
        scene: None,
    }
}

fn source_recipe(
    kind: &str,
    source: &Value,
    params: &Map<String, Value>,
    request: &SceneFrameRequest,
    local_time: MediaTime,
) -> Option<Value> {
    match kind {
        "text" => {
            let size = number(
                params.get("fontSizePx"),
                number(params.get("fontSize"), 15.0) * request.height as f64 / 90.0,
            );
            let nested_background = params.get("background").and_then(Value::as_object);
            let background_param = |flat: &str, key: &str| {
                params
                    .get(flat)
                    .or_else(|| nested_background.and_then(|values| values.get(key)))
            };
            let mut recipe = json!({"kind":"text", "width":request.width, "height":request.height,
                "content":string(params.get("content"), ""), "fontFamily":string(params.get("fontFamily"), "Arial"),
                "fontWeight":string(params.get("fontWeight"), "normal"), "fontStyle":string(params.get("fontStyle"), "normal"),
                "fontSizePx":size, "textAlign":string(params.get("textAlign"), "center"),
                "letterSpacing":number(params.get("letterSpacing"), 0.0),
                "lineHeightPx":number(params.get("lineHeightPx"), size * number(params.get("lineHeight"), 1.2)),
                "color":string(params.get("color"), "#ffffff"), "x":request.width as f64 / 2.0,
                "y":request.height as f64 / 2.0,
                "background":{
                    "enabled":background_param("background.enabled", "enabled").and_then(Value::as_bool).unwrap_or(false),
                    "color":string(background_param("background.color", "color"), "#000000"),
                    "paddingX":number(background_param("background.paddingX", "paddingX"), 30.0),
                    "paddingY":number(background_param("background.paddingY", "paddingY"), 42.0),
                    "offsetX":number(background_param("background.offsetX", "offsetX"), 0.0),
                    "offsetY":number(background_param("background.offsetY", "offsetY"), 0.0),
                    "cornerRadius":number(background_param("background.cornerRadius", "cornerRadius"), 0.0)
                },
                "fontSizeRatio":number(params.get("fontSize"), 15.0) / 15.0,
                "textDecoration":string(params.get("textDecoration"), "none")});
            // Only character animation depends on the clock. Sampled style is
            // already in params; adding time to static text defeats host/GPU reuse.
            if let Some(animation) = source.get("textAnimation").filter(|value| !value.is_null()) {
                recipe["textAnimation"] = animation.clone();
                recipe["localTime"] = json!(local_time);
                recipe["elementDuration"] = source.get("duration").cloned().unwrap_or(Value::Null);
            }
            Some(recipe)
        }
        "graphic" => Some(
            json!({"kind":"graphic", "definitionId":string(source.get("definitionId"), "rectangle"), "params":params, "width":512, "height":512}),
        ),
        _ => None,
    }
}

/// Existing mask semantics use the first authored mask. Providers own actual
/// matte IO; Rust owns the sampled shape, affine geometry, stroke and inversion.
fn mask_artifacts(
    request: &SceneFrameRequest,
    source: &Value,
    entry: &Value,
    occurrence: &str,
    transform: &QuadTransformDescriptor,
    textures: &mut Vec<SceneFrameTexture>,
) -> Result<(Vec<LayerMaskDescriptor>, Vec<FrameItemDescriptor>), FrameBuildError> {
    let mut mask_descriptors = Vec::new();
    let mut strokes = Vec::new();
    let Some(masks) = source.get("masks").and_then(Value::as_array) else {
        return Ok((mask_descriptors, strokes));
    };
    for mask in masks {
        let kind = string(mask.get("type"), "rectangle");
        let mask_id = string(mask.get("id"), "mask");
        let mut params = mask
            .get("params")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(sampled) = entry
            .get("maskParams")
            .and_then(|values| values.get(mask_id))
            .and_then(Value::as_object)
        {
            params.extend(sampled.clone());
        }
        if params.get("enabled").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        // Mask extents are authored normalized and scaled by `scale`; bake the
        // scale into the extent exactly once (`getBoxLikeGeometry`) so native
        // rasterizers that ignore `scale` for rectangle/ellipse/extruded shapes
        // still match the authoring geometry. `scale` stays in the recipe for the
        // freeform path and text layout, which consume it directly.
        let scale = crate::mask_domain::mask_scale(params.get("scale").and_then(Value::as_f64));
        let mask_width = crate::mask_domain::mask_extent(number(params.get("width"), 1.0), scale)
            * transform.width as f64;
        let mask_height = crate::mask_domain::mask_extent(number(params.get("height"), 1.0), scale)
            * transform.height as f64;
        let mut recipe = json!({"kind":"mask-shape", "shape":kind, "width":request.width, "height":request.height,
        "transform":transform, "x":transform.width as f64 * (0.5 + number(params.get("centerX"), 0.0)),
        "y":transform.height as f64 * (0.5 + number(params.get("centerY"), 0.0)),
        "maskWidth":mask_width,
        "maskHeight":mask_height,
        "rotationDegrees":number(params.get("rotation"), 0.0), "scale":scale,
        "strokeWidth":number(params.get("strokeWidth"), 0.0), "strokeColor":string(params.get("strokeColor"), "#ffffff"),
        "strokeAlign":string(params.get("strokeAlign"), "center"), "path":params.get("points").or_else(|| params.get("path")),
        "closed":params.get("closed").and_then(Value::as_bool).unwrap_or(true), "text":params});
        if kind == "pixelmask" {
            let matte_id = string(params.get("matteId"), "");
            if matte_id.is_empty() {
                continue;
            }
            let id = format!("matte:{occurrence}/{mask_id}");
            let mut matte = texture(
                id.clone(),
                "pixelmask",
                occurrence,
                request.width,
                request.height,
                entry.get("localTime").and_then(Value::as_i64).unwrap_or(0),
            );
            matte.params = params.clone();
            textures.push(matte);
            recipe["matteTextureId"] = Value::String(id);
        }
        let id = format!("mask:{occurrence}/{mask_id}");
        let mut mask_texture = texture(
            id.clone(),
            "mask-shape",
            occurrence,
            request.width,
            request.height,
            0,
        );
        mask_texture.recipe = Some(recipe.clone());
        textures.push(mask_texture);
        mask_descriptors.push(LayerMaskDescriptor {
            texture_id: id,
            feather: number(params.get("feather"), 0.0) as f32,
            inverted: params
                .get("inverted")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
        if number(params.get("strokeWidth"), 0.0) > 0.0 {
            let id = format!("stroke:{occurrence}/{mask_id}");
            recipe["strokeOnly"] = json!(true);
            let mut stroke_texture = texture(
                id.clone(),
                "mask-shape",
                occurrence,
                request.width,
                request.height,
                0,
            );
            stroke_texture.recipe = Some(recipe);
            textures.push(stroke_texture);
            strokes.push(FrameItemDescriptor::Layer(LayerDescriptor {
                texture_id: id,
                transform: full_canvas(request),
                opacity: 1.0,
                blend_mode: BlendMode::Normal,
                effect_pass_groups: Vec::new(),
                masks: Vec::new(),
                pre_transform_passes: Vec::new(),
                globe: None,
                motion: None,
            }));
        }
    }
    Ok((mask_descriptors, strokes))
}

fn gaussian_passes(intensity: f64, request: &SceneFrameRequest) -> Vec<EffectPass> {
    let sigma_x = intensity / 5.0 * request.width as f64 / 1920.0;
    let sigma_y = intensity / 5.0 * request.height as f64 / 1080.0;
    gaussian_blur_passes(sigma_x, sigma_y)
}

fn solid_background(css: &str) -> Option<[f32; 4]> {
    match css.trim() {
        "transparent" => return Some([0.0; 4]),
        "black" => return Some([0.0, 0.0, 0.0, 1.0]),
        "white" => return Some([1.0; 4]),
        _ => {}
    }
    let hex = css.trim().strip_prefix('#')?;
    let value = u32::from_str_radix(hex, 16).ok()?;
    let byte = |shift: u32| ((value >> shift) & 255_u32) as f32 / 255.0;
    match hex.len() {
        6 => Some([byte(16), byte(8), byte(0), 1.0]),
        8 => Some([byte(24), byte(16), byte(8), byte(0)]),
        _ => None,
    }
}

fn background_items(
    request: &SceneFrameRequest,
    background: Option<&Value>,
    prefix: &str,
    source: Option<&SceneFrameTexture>,
) -> Result<
    (
        CanvasClearDescriptor,
        Vec<FrameItemDescriptor>,
        Vec<SceneFrameTexture>,
    ),
    FrameBuildError,
> {
    let mut items = Vec::new();
    let mut textures = Vec::new();
    let nested = !prefix.is_empty();
    let clear = CanvasClearDescriptor {
        color: if nested {
            [0.0; 4]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        },
    };
    let Some(background) = background else {
        return Ok((clear, items, textures));
    };
    if string(background.get("type"), "color") == "blur" {
        if let Some(source) = source {
            let mut transform = full_canvas(request);
            let cover = (request.width as f32 / source.width as f32)
                .max(request.height as f32 / source.height as f32);
            transform.width = source.width as f32 * cover;
            transform.height = source.height as f32 * cover;
            items.push(FrameItemDescriptor::Layer(LayerDescriptor {
                texture_id: source.id.clone(),
                transform,
                opacity: 1.0,
                blend_mode: BlendMode::Normal,
                effect_pass_groups: vec![gaussian_passes(
                    number(background.get("blurIntensity"), 20.0),
                    request,
                )],
                masks: Vec::new(),
                pre_transform_passes: Vec::new(),
                globe: None,
                motion: None,
            }));
        }
    } else {
        let css = string(
            background.get("color"),
            if nested { "transparent" } else { "#000000" },
        );
        if let Some(mut color) = solid_background(css) {
            if !nested {
                // The project surface is opaque black beneath its background;
                // nested template textures retain their independent alpha.
                let alpha = color[3];
                for channel in &mut color[..3] {
                    *channel *= alpha;
                }
                color[3] = 1.0;
            }
            return Ok((CanvasClearDescriptor { color }, items, textures));
        }
        let id = format!("background:{prefix}");
        let mut background_texture = texture(
            id.clone(),
            "css-background",
            prefix,
            request.width,
            request.height,
            0,
        );
        background_texture.recipe = Some(
            json!({"kind":"css-background", "css":css, "width":request.width, "height":request.height}),
        );
        textures.push(background_texture);
        items.push(FrameItemDescriptor::Layer(LayerDescriptor {
            texture_id: id,
            transform: full_canvas(request),
            opacity: 1.0,
            blend_mode: BlendMode::Normal,
            effect_pass_groups: Vec::new(),
            masks: Vec::new(),
            pre_transform_passes: Vec::new(),
            globe: None,
            motion: None,
        }));
    }
    Ok((clear, items, textures))
}

pub fn build_scene_frame(request: &SceneFrameRequest) -> Result<SceneFrameOutput, FrameBuildError> {
    build_recursive(
        request,
        &request.payload,
        request.time,
        "",
        request.background.as_ref(),
        0,
    )
}

fn build_recursive(
    request: &SceneFrameRequest,
    payload: &Value,
    time: MediaTime,
    prefix: &str,
    background: Option<&Value>,
    depth: usize,
) -> Result<SceneFrameOutput, FrameBuildError> {
    if depth > 32 {
        return Err(invalid("template nesting exceeds 32 levels"));
    }
    let mut diagnostics = Vec::new();
    let payload = prepared_payload(payload, prefix, &mut diagnostics)?;
    let raw = raw_elements(&payload);
    let overrides = source_overrides(request, &payload, prefix)?;
    let state = resolve_state(request, &payload, time, Some(&overrides.geometry))?;
    let mut items = Vec::new();
    let mut textures = Vec::new();
    let mut element_items: HashMap<String, usize> = HashMap::new();
    let mut transitions = Vec::new();
    let mut audio = state
        .get("audio")
        .and_then(Value::as_array)
        .map(|audio| {
            audio
                .iter()
                .map(|entry| qualify_audio(entry, prefix))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for entry in active_entries(&state)? {
        let track_id = string(entry.get("trackId"), "main");
        let element_id = string(entry.get("elementId"), "unknown");
        let occurrence = occurrence(prefix, track_id, element_id);
        let source = raw
            .get(&(track_id.to_owned(), element_id.to_owned()))
            .copied()
            .ok_or_else(|| invalid("resolver entry has no raw element"))?;
        let kind = string(entry.get("type"), "graphic");
        let contribution = contribution(request, &occurrence);
        let motion = if is_motion_gauge(kind, source) {
            if contribution
                .and_then(|fields| fields.get("motion"))
                .is_none()
            {
                diagnostics.push(diagnostic(
                    "missing-motion-gauge-provider",
                    "Motion gauge requires host pose sampling",
                    &occurrence,
                    source,
                ));
                continue;
            }
            let motion: Option<MotionGaugeDescriptor> =
                decode_contribution(contribution, "motion", &occurrence)?;
            if motion.is_none() {
                continue;
            }
            motion
        } else {
            None
        };
        let mut effect_pass_groups: Vec<Vec<EffectPass>> =
            decode_contribution(contribution, "effectPassGroups", &occurrence)?;
        let pre_transform_passes: Vec<EffectPass> =
            decode_contribution(contribution, "preTransformPasses", &occurrence)?;
        let effects_handled: bool =
            decode_contribution(contribution, "effectsHandled", &occurrence)?;
        // Built-in effects are evaluated here from the shared effects crate.
        // A host contribution still wins when present (plugin providers and
        // legacy callers), and `effectsHandled` keeps explicit host ownership
        // of a deliberately empty chain.
        let mut effects_resolved = effects_handled;
        if effect_pass_groups.is_empty() && !effects_handled {
            if let BuiltinEffectGroups::Handled(groups) = builtin_effect_groups(
                kind,
                source,
                entry,
                request.width as f64,
                request.height as f64,
            ) {
                effect_pass_groups = groups;
                effects_resolved = true;
            }
        }
        let mut transform = quad(entry, request)?;
        if kind == "effect" {
            transform = full_canvas(request);
        }
        let (masks, strokes) = mask_artifacts(
            request,
            source,
            entry,
            &occurrence,
            &transform,
            &mut textures,
        )?;
        if let Some(auxiliary) = contribution.and_then(|value| value.get("auxTextures")) {
            let auxiliary: Vec<SceneFrameTexture> = serde_json::from_value(auxiliary.clone())
                .map_err(|error| {
                    invalid(format!(
                        "Invalid auxiliary textures for {occurrence}: {error}"
                    ))
                })?;
            for texture in auxiliary {
                // A shared provider asset (e.g. one LUT across two clips) is
                // requested by each occurrence but materialized once per frame.
                if !textures.iter().any(|existing| existing.id == texture.id) {
                    textures.push(texture);
                }
            }
        }
        if kind == "effect" {
            if effect_pass_groups.is_empty() {
                // A handled zero-pass effect (e.g. blur at intensity 0) is a
                // valid render; only genuinely unresolved providers are
                // diagnosed.
                if !effects_resolved {
                    diagnostics.push(diagnostic(
                        "missing-effect-provider",
                        "Effect has no available shader provider",
                        &occurrence,
                        source,
                    ));
                }
            } else {
                items.push(FrameItemDescriptor::SceneEffect {
                    effect_pass_groups,
                    masks,
                });
                for stroke in strokes {
                    items.push(stroke);
                }
            }
            continue;
        }
        // An enabled clip effect that no host/provider evaluated would render
        // as if absent. `effectsHandled` lets a host state it evaluated them
        // (possibly producing zero passes) so builtins keep executing through
        // the shared Rust evaluator instead of being reimplemented in TS.
        if effect_pass_groups.is_empty() && !effects_resolved && has_enabled_effects(source) {
            diagnostics.push(diagnostic(
                "missing-effect-provider",
                "Enabled clip effects require a host effect provider",
                &occurrence,
                source,
            ));
        }
        let local_time = entry.get("localTime").and_then(Value::as_i64).unwrap_or(0);
        let source_time = entry.get("sourceTime").cloned();
        // Resource identity is occurrence-scoped; sampled source time remains in `source_time`.
        // Keeping it out of the ID lets the compositor overwrite one retained texture per clip.
        let id = format!("source:{occurrence}:{kind}");
        let mut params = source.as_object().cloned().unwrap_or_default();
        if let Some(sampled) = entry.get("params").and_then(Value::as_object) {
            params.extend(sampled.clone());
        }
        if let Some(extra) = contribution
            .and_then(|value| value.get("textureParams"))
            .and_then(Value::as_object)
        {
            params.extend(extra.clone());
        }
        let media_id = source.get("mediaId").and_then(Value::as_str);
        // Rasterized gauge/sticker bitmaps own their intrinsic size; a media id
        // on a gauge addresses telemetry, not the bitmap.
        let (width, height) = overrides
            .intrinsic
            .get(track_id)
            .and_then(|dims| dims.get(element_id))
            .copied()
            .or_else(|| {
                matches!(kind, "graphic" | "sticker" | "gauge")
                    .then(|| crate::resolve::authored_intrinsic_dimensions(source))
                    .flatten()
            })
            .map(|(width, height)| (width.round() as u32, height.round() as u32))
            .or_else(|| {
                if matches!(kind, "graphic" | "sticker" | "gauge") {
                    None
                } else {
                    media_id
                        .and_then(|id| request.media.get(id))
                        .map(|media| (media.width, media.height))
                }
            })
            .unwrap_or(if matches!(kind, "graphic" | "sticker" | "gauge") {
                (512, 512)
            } else {
                (request.width, request.height)
            });
        let mut resource = texture(id.clone(), kind, &occurrence, width, height, local_time);
        resource.media_id = media_id.map(str::to_owned);
        resource.source_time = source_time;
        resource.params = params;
        if kind == "template-clip" {
            let child = source
                .get("templateScene")
                .ok_or_else(|| invalid(format!("Template {occurrence} has no scene")))?;
            let child = apply_template_overrides(child, source)?;
            let nested = build_recursive(
                request,
                &child,
                template_time(entry, source, time),
                &occurrence,
                None,
                depth + 1,
            )?;
            diagnostics.extend(nested.diagnostics.iter().cloned());
            audio.extend(nested.audio.iter().cloned());
            resource.kind = "scene".into();
            resource.scene = Some(Box::new(nested));
        } else {
            resource.recipe = contribution
                .and_then(|value| value.get("recipe"))
                .cloned()
                .or_else(|| source_recipe(kind, source, &resource.params, request, local_time));
        }
        let params = entry.get("params").and_then(Value::as_object);
        if motion.is_none() {
            textures.push(resource);
        }
        let layer = LayerDescriptor {
            texture_id: id,
            transform,
            opacity: number(params.and_then(|params| params.get("opacity")), 1.0).clamp(0.0, 1.0)
                as f32,
            blend_mode: blend_mode(string(
                params.and_then(|params| params.get("blendMode")),
                "normal",
            )),
            effect_pass_groups,
            masks,
            pre_transform_passes,
            globe: None,
            motion,
        };
        element_items.insert(occurrence.clone(), items.len());
        items.push(FrameItemDescriptor::Layer(layer));
        for stroke in strokes {
            items.push(stroke);
        }
        if let Some(transition) = entry.get("transition").and_then(Value::as_object) {
            transitions.push((track_id.to_owned(), transition.clone()));
        }
    }
    let mut seen = HashSet::new();
    let mut remove = HashSet::new();
    let mut replacements = HashMap::new();
    for (track, transition) in transitions {
        let transition_id = string(transition.get("id"), "");
        if !seen.insert((track.clone(), transition_id.to_owned())) {
            continue;
        }
        let a = occurrence(prefix, &track, string(transition.get("elementAId"), ""));
        let b = occurrence(prefix, &track, string(transition.get("elementBId"), ""));
        let (Some(&a_index), Some(&b_index)) = (element_items.get(&a), element_items.get(&b))
        else {
            continue;
        };
        let (FrameItemDescriptor::Layer(layer_a), FrameItemDescriptor::Layer(layer_b)) =
            (&items[a_index], &items[b_index])
        else {
            continue;
        };
        let contribution_key = format!("transition:{}", occurrence(prefix, &track, transition_id));
        let provider = contribution(request, &contribution_key);
        let raw_type = string(transition.get("type"), "cross-dissolve");
        let (shader, uniforms) = if let Some(provider) = provider {
            let shader = string(provider.get("shader"), raw_type).to_owned();
            let uniforms: HashMap<String, UniformValue> =
                decode_contribution(Some(provider), "uniforms", &contribution_key)?;
            (shader, uniforms)
        } else {
            let empty_params = Map::new();
            let authored_params = transition
                .get("params")
                .and_then(Value::as_object)
                .unwrap_or(&empty_params);
            match transitions::resolve_builtin_transition(raw_type, authored_params) {
                Some((builtin_shader, builtin_uniforms)) => {
                    (builtin_shader.to_owned(), builtin_uniforms)
                }
                None => (raw_type.to_owned(), HashMap::new()),
            }
        };
        replacements.insert(
            a_index.max(b_index),
            FrameItemDescriptor::Transition(TransitionDescriptor {
                layer_a: layer_a.clone(),
                layer_b: layer_b.clone(),
                shader,
                progress: number(transition.get("progress"), 0.0) as f32,
                uniforms,
            }),
        );
        remove.insert(a_index);
        remove.insert(b_index);
    }
    let mut composed = Vec::with_capacity(items.len());
    for (index, item) in items.into_iter().enumerate() {
        if let Some(replacement) = replacements.remove(&index) {
            composed.push(replacement);
        } else if !remove.contains(&index) {
            composed.push(item);
        }
    }
    let backdrop_source = textures
        .iter()
        .find(|texture| matches!(texture.kind.as_str(), "video" | "image"));
    let (clear, mut items, mut background_textures) =
        background_items(request, background, prefix, backdrop_source)?;
    items.extend(composed);
    background_textures.extend(textures);
    let mut ids = HashSet::with_capacity(background_textures.len());
    if background_textures.iter().any(|texture| {
        texture.width == 0 || texture.height == 0 || !ids.insert(texture.id.as_str())
    }) {
        return Err(invalid(
            "frame resources contain zero dimensions or duplicate texture identities",
        ));
    }
    Ok(SceneFrameOutput {
        frame: FrameDescriptor {
            width: request.width,
            height: request.height,
            clear,
            items,
            time: time as f32 / time::TICKS_PER_SECOND as f32,
            frame_index: 0,
        },
        textures: background_textures,
        diagnostics,
        audio,
    })
}
