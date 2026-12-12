//! Session-facing edit executor — protocol commands dispatched to the
//! pure edit functions on a document **draft** (Task 1.1 of the
//! timeline edit command protocol plan).
//!
//! This module is the composition seam the protocol design calls the
//! "host-layer executor": it takes the document as canonical JSON
//! (the same shape `history.rs` snapshots), plus a wire command as
//! JSON, applies the matching pure edit function, and returns either a changed
//! scene payload (commit is the caller's job) or a structured rejection.
//! Legacy typed edits coexist with lossless raw semantic animation/retime edits.
//! It knows nothing about sessions,
//! revisions, or history — those stay in the host.
//!
//! Commands arrive as plain JSON with the `TimelineEditCommand` wire
//! shapes (contract crate `rimecut-headless` owns the typed mirror);
//! consuming values keeps the P0 dependency direction intact
//! (contract below, SDK above).

use crate::schema::TScene;
use serde_json::Value;

const BATCH_ELEMENT_TOKEN: &str = "__rimecut_batch_element_token";
const MAX_SAFE_TICK: i64 = 9_007_199_254_740_991;

/// Structured rejection: a stable reason slug the host maps onto
/// `EngineErrorCode`s (`element-not-found`, `scene-not-found`,
/// `payload-invalid`, `kind-unsupported`).
#[derive(Debug, Clone, PartialEq)]
pub struct EditRejection {
    pub reason: String,
    pub detail: String,
}

/// Outcome of dispatching one edit command onto a document draft.
#[derive(Debug, Clone)]
pub enum EditExecOutcome {
    /// The edit applied; `scene_payload` is the re-encoded scene
    /// payload to write back into the document's scene entry.
    Applied {
        scene_id: String,
        scene_payload: Value,
    },
    AppliedWithSettings {
        scene_id: String,
        scene_payload: Value,
        project_settings: Value,
    },
    Rejected(EditRejection),
}

/// Dispatch a wire-shaped edit command (`TimelineEditCommand` as JSON)
/// onto the document draft. Leaf commands return one changed scene payload;
/// `timeline.batch` composes leaf commands atomically on a private draft.
pub fn execute_edit_on_document(document: &Value, command: &Value) -> EditExecOutcome {
    match command["kind"].as_str().unwrap_or_default() {
        "timeline.trim" => execute_trim(document, command),
        "timeline.resize" => match crate::execute_resize(document, command) {
            Ok((scene_id, scene_payload)) => EditExecOutcome::Applied {
                scene_id,
                scene_payload,
            },
            Err(detail) => {
                let reason = if detail.starts_with("resize scene not found:") {
                    "scene-not-found"
                } else if detail.starts_with("resize source track not found:")
                    || detail.starts_with("resize target not found:")
                {
                    "element-not-found"
                } else {
                    "payload-invalid"
                };
                reject(reason, &detail)
            }
        },
        "timeline.insert" => execute_insert(document, command),
        "timeline.delete" => execute_delete(document, command),
        "timeline.move" => execute_move(document, command),
        "timeline.split" => execute_split(document, command),
        "timeline.ripple-delete" => execute_ripple_delete(document, command),
        "timeline.add-track" => execute_add_track(document, command),
        "timeline.duplicate" => match crate::duplicate_domain::execute(document, command) {
            Ok((scene_id, scene_payload)) => EditExecOutcome::Applied {
                scene_id,
                scene_payload,
            },
            Err(error) => reject(error.reason, &error.detail),
        },
        "timeline.paste" => match crate::paste_domain::execute(document, command) {
            Ok((scene_id, scene_payload)) => EditExecOutcome::Applied {
                scene_id,
                scene_payload,
            },
            Err(error) => reject(error.reason, &error.detail),
        },
        "timeline.remove-track" => execute_remove_track(document, command),
        "timeline.add-bookmark" => execute_add_bookmark(document, command),
        "timeline.edit-bookmark" => crate::bookmark_domain::execute(document, command),
        "timeline.set-transition" => execute_set_transition(document, command),
        "timeline.remove-transition" => execute_remove_transition(document, command),
        "timeline.set-effect" => execute_element_scoped(document, command, Scoped::SetEffect),
        "timeline.remove-effect" => execute_element_scoped(document, command, Scoped::RemoveEffect),
        "timeline.set-mask" => execute_element_scoped(document, command, Scoped::SetMask),
        "timeline.remove-mask" => execute_element_scoped(document, command, Scoped::RemoveMask),
        "timeline.set-animation" => execute_set_animation(document, command),
        "timeline.remove-animation" => execute_remove_animation(document, command),
        "timeline.set-params" => execute_set_params(document, command),
        "timeline.set-track-state" => execute_set_track_state(document, command),
        "timeline.set-element-state" | "timeline.toggle-source-audio" => {
            crate::element_state_domain::execute(document, command)
        }
        "timeline.edit-effect" => crate::effect_domain::execute(document, command),
        "timeline.edit-mask" => crate::mask_domain::execute(document, command),
        "timeline.edit-transition" => crate::transition_domain::execute(document, command),
        "timeline.edit-animation" | "timeline.edit-retime" | "timeline.edit-movement" => {
            execute_semantic_element(document, command)
        }
        "timeline.edit-element" => execute_element_edit(document, command),
        "timeline.batch" => execute_batch(document, command),
        other => EditExecOutcome::Rejected(EditRejection {
            reason: "kind-unsupported".into(),
            detail: format!("executor slice supports timeline.trim/insert, got {other}"),
        }),
    }
}

/// Semantic authoring keeps scenes raw and publishes only after every matching
/// record on the explicit source track independently passes its native owner.
fn execute_semantic_element(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let Some(command_id) = non_empty(command["commandId"].as_str()) else {
        return reject("payload-invalid", "commandId missing");
    };
    let payload = &command["payload"];
    let kind = command["kind"].as_str().unwrap_or_default();
    if let Err(detail) = validate_semantic_element(payload, kind) {
        return reject("payload-invalid", &detail);
    }
    let Some(original) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", "animation edit scene missing");
    };
    let Some(source_track) = non_empty(payload["sourceTrackId"].as_str()) else {
        return reject("payload-invalid", "sourceTrackId missing");
    };
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let Some((location, track)) = raw_scene_tracks(&original)
        .find(|(_, track)| track["id"].as_str() == Some(source_track.as_str()))
    else {
        return reject(
            "element-not-found",
            "sourceTrackId does not identify a scene track",
        );
    };
    let Some(elements) = track["elements"].as_array() else {
        return reject("payload-invalid", "source track elements must be an array");
    };
    let mut scene_payload = original.clone();
    let mut found = false;
    for (index, target) in elements
        .iter()
        .enumerate()
        .filter(|(_, element)| element["id"].as_str() == Some(element_id.as_str()))
    {
        found = true;
        let operation_id = format!("{command_id}:target:{index}");
        let result = match kind {
            "timeline.edit-retime" => {
                crate::retime_edit::apply_raw_retime_edit(target, payload, &operation_id)
            }
            "timeline.edit-animation" => {
                crate::animation_edit::apply_raw_animation_edit(target, payload, &operation_id)
            }
            "timeline.edit-movement" => {
                let metadata = target["mediaId"].as_str().and_then(|media_id| {
                    document["media"]
                        .as_array()?
                        .iter()
                        .find(|entry| entry["mediaId"].as_str() == Some(media_id))?
                        .get("metadata")
                });
                crate::movement_edit::apply_raw_movement_edit(
                    target,
                    payload,
                    &operation_id,
                    metadata,
                )
            }
            _ => Err("unsupported semantic element action".into()),
        };
        match result {
            Ok(replacement) => {
                if let Err(detail) = safe_delete_interval(&replacement) {
                    return reject("payload-invalid", detail);
                }
                let Some(output) = raw_track_elements_mut(&mut scene_payload, location) else {
                    return reject(
                        "payload-invalid",
                        "source track disappeared from private draft",
                    );
                };
                output[index] = replacement;
            }
            Err(detail) => return reject(semantic_animation_error_reason(&detail), &detail),
        }
    }
    if !found {
        return reject(
            "element-not-found",
            "elementId is not present on sourceTrackId",
        );
    }
    if payload["ripple"].as_str() == Some("close") {
        let selected = std::collections::HashSet::from([element_id.to_owned()]);
        if let Err(detail) =
            apply_batch_ripple_with_duplicates(&original, &mut scene_payload, Some(&selected), true)
        {
            return reject("payload-invalid", detail);
        }
    }
    EditExecOutcome::Applied {
        scene_id,
        scene_payload,
    }
}

fn execute_element_edit(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(source_track) = non_empty(payload["sourceTrackId"].as_str()) else {
        return reject("payload-invalid", "sourceTrackId missing");
    };
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    if let Err(detail) = crate::element_edit::validate_element_edit_payload(payload) {
        return reject("payload-invalid", &detail);
    }
    let Some(original) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", "element edit scene missing");
    };
    let Some((location, track)) = raw_scene_tracks(&original)
        .find(|(_, track)| track["id"].as_str() == Some(source_track.as_str()))
    else {
        return reject(
            "element-not-found",
            "sourceTrackId does not identify a scene track",
        );
    };
    let Some(elements) = track["elements"].as_array() else {
        return reject("payload-invalid", "source track elements must be an array");
    };
    let matches: Vec<usize> = elements
        .iter()
        .enumerate()
        .filter_map(|(index, element)| {
            (element["id"].as_str() == Some(element_id.as_str())).then_some(index)
        })
        .collect();
    if matches.is_empty() {
        return reject(
            "element-not-found",
            "elementId is not present on sourceTrackId",
        );
    }
    let mut scene_payload = original.clone();
    for index in matches {
        let Some(current) = elements.get(index) else {
            return reject(
                "payload-invalid",
                "source track disappeared from private draft",
            );
        };
        let mut replacement =
            match crate::element_edit::apply_raw_element_edit(current, payload, document) {
                Ok(value) => value,
                Err(detail) => {
                    let reason = if (detail.contains("target") && detail.contains("missing"))
                        || detail.contains("not declared")
                    {
                        "element-not-found"
                    } else {
                        "payload-invalid"
                    };
                    return reject(reason, &detail);
                }
            };
        if payload["action"].as_str() == Some("set-timing")
            && payload.get("startTime").is_some()
            && location.0 == "main"
        {
            let earliest = elements
                .iter()
                .filter(|element| element["id"].as_str() != Some(element_id.as_str()))
                .filter_map(|element| element["startTime"].as_i64())
                .min();
            let requested = replacement["startTime"].as_i64().unwrap_or_default();
            if earliest.is_none_or(|start| requested <= start) {
                replacement["startTime"] = Value::from(0);
            }
        }
        let Some(output) = raw_track_elements_mut(&mut scene_payload, location) else {
            return reject(
                "payload-invalid",
                "source track disappeared from private draft",
            );
        };
        output[index] = replacement;
    }
    EditExecOutcome::Applied {
        scene_id,
        scene_payload,
    }
}

fn validate_semantic_element(payload: &Value, kind: &str) -> Result<(), String> {
    match kind {
        "timeline.edit-retime" => crate::retime_edit::validate_retime_edit_payload(payload),
        "timeline.edit-animation" => crate::animation_edit::validate_raw_animation_edit(payload),
        "timeline.edit-movement" => crate::movement_edit::validate_movement_edit_payload(payload),
        _ => Err("unsupported semantic element action".into()),
    }
}

fn semantic_animation_error_reason(detail: &str) -> &'static str {
    if detail.starts_with("Movement range '") && detail.contains("not found on element") {
        return "element-not-found";
    }
    if [
        "retime point not found:",
        "animation property has no keys",
        "requested animation keyframes are missing",
        "requested animation keyframe is missing",
        "requested animation component keyframe is missing",
        "pasted animation channel is missing",
        "pasted animation keyframe is missing",
    ]
    .iter()
    .any(|prefix| detail.starts_with(prefix))
    {
        "element-not-found"
    } else {
        "payload-invalid"
    }
}

/// Execute all inner operations on one private document draft. Only the final
/// scene payload is returned to the host for its single public commit.
fn execute_batch(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let Some(command_id) = non_empty(command["commandId"].as_str()) else {
        return reject("payload-invalid", "commandId missing");
    };
    if command["payload"]["payloadVersion"].as_i64() != Some(1) {
        return reject("payload-invalid", "batch payloadVersion must be exactly 1");
    }
    let Some(operations) = command["payload"]["operations"].as_array() else {
        return reject("payload-invalid", "batch operations must be an array");
    };
    if operations.is_empty() {
        return reject("payload-invalid", "batch operations must not be empty");
    }

    let policy = match command["payload"].get("ripplePolicy") {
        None => None,
        Some(Value::String(value)) if value == "close" || value == "leave" => Some(value.as_str()),
        _ => return reject("payload-invalid", "ripplePolicy must be close or leave"),
    };
    let prune = match command["payload"].get("pruneEmptyTracks") {
        None => false,
        Some(Value::Bool(value)) => *value,
        _ => return reject("payload-invalid", "pruneEmptyTracks must be boolean"),
    };
    let Some(mut original) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", "batch scene missing");
    };
    let mut moved_ids = std::collections::HashSet::new();
    let mut moved_source_pairs = std::collections::HashSet::new();
    let mut ripple_ids = std::collections::HashSet::new();
    let mut semantic_ripple = false;
    for operation in operations {
        let Some((kind, payload)) = batch_operation_parts(operation) else {
            continue;
        };
        if kind == "timeline.move" && valid_move_reference(payload) {
            let Some(id) = payload["elementId"].as_str() else {
                continue;
            };
            let source = payload
                .get("sourceTrackId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !moved_ids.insert((source.to_owned(), id.to_owned())) {
                return reject(
                    "payload-invalid",
                    "batch contains duplicate move element references",
                );
            }
            if let Some(source) = payload.get("sourceTrackId").and_then(Value::as_str) {
                moved_source_pairs.insert((source.to_owned(), id.to_owned()));
                let found = raw_scene_tracks(&original).any(|(_, track)| {
                    track["id"].as_str() == Some(source)
                        && track["elements"].as_array().is_some_and(|elements| {
                            elements
                                .iter()
                                .any(|element| element["id"].as_str() == Some(id))
                        })
                });
                if !found {
                    return reject(
                        "element-not-found",
                        "move sourceTrackId does not match original element track",
                    );
                }
            } else if let Some(source) = raw_scene_tracks(&original).find_map(|(_, track)| {
                track["elements"]
                    .as_array()?
                    .iter()
                    .any(|element| element["id"].as_str() == Some(id))
                    .then(|| track["id"].as_str())
                    .flatten()
            }) {
                // Omitted sources follow the executor's original lookup order:
                // the first track that holds the element id.
                moved_source_pairs.insert((source.to_owned(), id.to_owned()));
            }
        }
        if matches!(kind, "timeline.move" | "timeline.trim")
            && payload["ripplePolicy"].as_str() == Some("close")
        {
            if let Some(id) = payload["elementId"].as_str() {
                ripple_ids.insert(id.to_owned());
            }
        }
        if kind == "timeline.resize" {
            if let Err(detail) = crate::validate_resize_payload(payload) {
                return reject("payload-invalid", &format!("batch payload: {detail}"));
            }
            semantic_ripple = true;
            if policy.is_none() && payload["ripplePolicy"].as_str() == Some("close") {
                if let Some(elements) = payload["elements"].as_array() {
                    for element in elements {
                        if let Some(id) = element["elementId"].as_str() {
                            ripple_ids.insert(id.to_owned());
                        }
                    }
                }
            }
        }
        if kind == "timeline.edit-movement" {
            if let Err(detail) = validate_semantic_element(payload, kind) {
                return reject("payload-invalid", &format!("batch payload: {detail}"));
            }
        }
        if matches!(kind, "timeline.edit-animation" | "timeline.edit-retime") {
            if let Err(detail) = validate_semantic_element(payload, kind) {
                return reject("payload-invalid", &format!("batch payload: {detail}"));
            }
            semantic_ripple = true;
            if policy.is_none() && payload["ripple"].as_str() == Some("close") {
                if let Some(id) = payload["elementId"].as_str() {
                    ripple_ids.insert(id.to_owned());
                }
            }
        }
    }
    let mut draft = document.clone();
    if let Some(scene) = scene_payload_clone(&draft, &scene_id) {
        let mut annotated = scene;
        annotate_batch_element_tokens(&mut annotated);
        if !replace_scene_payload(&mut draft, &scene_id, annotated) {
            return reject("scene-not-found", "batch scene missing");
        }
    }
    // The same private tokens mark the pre-edit scene so ripple identity
    // survives moves until finalization; they never reach the result.
    annotate_batch_element_tokens(&mut original);
    let mut final_payload = None;
    for (index, operation) in operations.iter().enumerate() {
        let Some((kind, payload)) = batch_operation_parts(operation) else {
            return reject(
                "payload-invalid",
                &format!("operation {index} must contain only kind and payload"),
            );
        };
        if kind == "timeline.batch" {
            return reject(
                "kind-unsupported",
                &format!("operation {index} cannot be a nested timeline.batch"),
            );
        }
        if !is_batch_operation_kind(kind) {
            return reject(
                "kind-unsupported",
                &format!("operation {index} has unsupported kind {kind}"),
            );
        }
        if payload["payloadVersion"].as_i64() != Some(1) {
            return reject(
                "payload-invalid",
                &format!("operation {index} payloadVersion must be exactly 1"),
            );
        }

        let mut payload = payload.clone();
        if kind == "timeline.move" {
            let source = payload
                .get("sourceTrackId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let id = payload.get("elementId").and_then(Value::as_str);
            if let (Some(source), Some(id)) = (source.as_deref(), id) {
                let ordinal = raw_scene_tracks(&original)
                    .filter(|(_, track)| track["id"].as_str() == Some(source))
                    .find_map(|(_, track)| {
                        track["elements"]
                            .as_array()?
                            .iter()
                            .filter(|element| element["id"].as_str() == Some(id))
                            .position(|_| true)
                    });
                if let Some(ordinal) = ordinal {
                    payload["sourceElementOrdinal"] = Value::from(ordinal as u64);
                    payload["sourceElementToken"] = Value::from(format!("{source}#{ordinal}"));
                }
            }
        }
        if matches!(kind, "timeline.edit-animation" | "timeline.edit-retime") {
            // The original payload, including policy, passed strict validation
            // above. Whole-batch original/final diffing owns any gap closure.
            payload["ripple"] = Value::from("leave");
        }
        if matches!(kind, "timeline.move" | "timeline.trim" | "timeline.resize") {
            // Validate the original policy even when the batch overrides it.
            if payload
                .get("ripplePolicy")
                .is_some_and(|v| !matches!(v.as_str(), Some("close" | "leave")))
            {
                return reject("payload-invalid", "ripplePolicy must be close or leave");
            }
            payload["ripplePolicy"] = Value::from("leave");
        }
        if kind == "timeline.ripple-delete" && policy.is_some() {
            if !matches!(payload["gapPolicy"].as_str(), Some("close" | "leave")) {
                return reject("payload-invalid", "gapPolicy must be close or leave");
            }
            payload["gapPolicy"] = Value::from("leave");
        }
        let inner = serde_json::json!({
            "kind": kind,
            "commandId": format!("{command_id}:{index}"),
            "expectedRevision": command["expectedRevision"],
            "sceneId": scene_id.as_str(),
            "payload": payload,
        });
        match execute_edit_on_document(&draft, &inner) {
            EditExecOutcome::AppliedWithSettings {
                scene_id: applied_scene_id,
                scene_payload,
                project_settings,
            } => {
                if applied_scene_id != scene_id {
                    return reject("payload-invalid", "operation changed unexpected scene");
                }
                let Some(settings) = project_settings.as_object() else {
                    return reject("payload-invalid", "settings must be object");
                };
                for (key, value) in settings {
                    if key == "renderSettings" {
                        draft[key] = value.clone();
                    } else if matches!(key.as_str(), "frameRateNumerator" | "frameRateDenominator")
                    {
                        draft["timeline"][key] = value.clone();
                    } else {
                        return reject("payload-invalid", "unknown project setting");
                    }
                }
                if !replace_scene_payload(&mut draft, &scene_id, scene_payload.clone()) {
                    return reject("scene-not-found", "scene vanished during batch");
                }
                final_payload = Some(scene_payload);
            }
            EditExecOutcome::Applied {
                scene_id: applied_scene_id,
                scene_payload,
            } => {
                if applied_scene_id != scene_id {
                    return reject(
                        "payload-invalid",
                        &format!("operation {index} changed an unexpected scene"),
                    );
                }
                if !replace_scene_payload(&mut draft, &scene_id, scene_payload.clone()) {
                    return reject(
                        "scene-not-found",
                        &format!("scene {scene_id} vanished during batch"),
                    );
                }
                final_payload = Some(scene_payload);
            }
            EditExecOutcome::Rejected(rejection) => {
                return reject(
                    &rejection.reason,
                    &format!("operation {index}: {}", rejection.detail),
                );
            }
        }
    }

    let Some(mut scene_payload) = final_payload else {
        return reject("payload-invalid", "batch produced no scene");
    };
    if policy == Some("close") || (policy.is_none() && !ripple_ids.is_empty()) {
        let selected = if policy == Some("close") {
            None
        } else {
            Some(&ripple_ids)
        };
        let last_duplicate_wins = semantic_ripple;
        let result = apply_batch_ripple_with_move_identities(
            &original,
            &mut scene_payload,
            selected,
            last_duplicate_wins,
            Some(&moved_source_pairs),
        );
        if let Err(detail) = result {
            return reject("payload-invalid", detail);
        }
    }
    // Identity tokens are private to the draft and must not survive commit.
    strip_batch_element_tokens(&mut scene_payload);
    if prune {
        for group in ["overlay", "audio"] {
            if let Some(tracks) = scene_payload["tracks"][group].as_array_mut() {
                tracks.retain(|track| !track["elements"].as_array().is_some_and(Vec::is_empty));
            }
        }
    }
    let mut settings = serde_json::Map::new();
    for key in ["frameRateNumerator", "frameRateDenominator"] {
        if document["timeline"][key] != draft["timeline"][key] {
            settings.insert(key.into(), draft["timeline"][key].clone());
        }
    }
    if document.get("renderSettings") != draft.get("renderSettings") {
        settings.insert(
            "renderSettings".into(),
            draft.get("renderSettings").cloned().unwrap_or(Value::Null),
        );
    }
    if settings.is_empty() {
        EditExecOutcome::Applied {
            scene_id,
            scene_payload,
        }
    } else {
        EditExecOutcome::AppliedWithSettings {
            scene_id,
            scene_payload,
            project_settings: Value::Object(settings),
        }
    }
}

fn valid_move_reference(payload: &Value) -> bool {
    let Some(object) = payload.as_object() else {
        return false;
    };
    object.keys().all(|key| {
        matches!(
            key.as_str(),
            "payloadVersion"
                | "elementId"
                | "toTrackId"
                | "sourceTrackId"
                | "position"
                | "startTime"
                | "ripplePolicy"
        )
    }) && payload["payloadVersion"].as_i64() == Some(1)
        && ["elementId", "toTrackId"]
            .iter()
            .all(|key| payload[*key].as_str().is_some_and(|v| !v.is_empty()))
        && payload
            .get("sourceTrackId")
            .is_none_or(|v| v.as_str().is_some_and(|s| !s.is_empty()))
        && ["position", "startTime"]
            .iter()
            .all(|key| payload.get(*key).is_none_or(|v| v.as_u64().is_some()))
        && payload
            .get("ripplePolicy")
            .is_none_or(|v| matches!(v.as_str(), Some("close" | "leave")))
}

fn interval(element: &Value) -> Result<(i64, i64), &'static str> {
    let (start, duration) = safe_delete_interval(element)?;
    Ok((
        start,
        start.checked_add(duration).ok_or("interval end overflow")?,
    ))
}

fn union_intervals(mut intervals: Vec<(i64, i64)>) -> Vec<(i64, i64)> {
    intervals.sort_unstable();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (start, end) in intervals {
        if start >= end {
            continue;
        }
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                last.1 = last.1.max(end);
                continue;
            }
        }
        merged.push((start, end));
    }
    merged
}

/// Private batch identity: the element id plus the token stamped from its
/// original track and per-id ordinal. The pair stays unique even though a
/// token repeats across different ids on one track.
fn batch_element_identity(element: &Value) -> Option<(&str, &str)> {
    Some((
        element["id"].as_str()?,
        element.get(BATCH_ELEMENT_TOKEN)?.as_str()?,
    ))
}

pub(crate) fn apply_batch_ripple_with_duplicates(
    original: &Value,
    final_scene: &mut Value,
    selected: Option<&std::collections::HashSet<String>>,
    last_duplicate_wins: bool,
) -> Result<(), &'static str> {
    apply_batch_ripple_with_move_identities(
        original,
        final_scene,
        selected,
        last_duplicate_wins,
        None,
    )
}

fn apply_batch_ripple_with_move_identities(
    original: &Value,
    final_scene: &mut Value,
    selected: Option<&std::collections::HashSet<String>>,
    last_duplicate_wins: bool,
    moved_source_pairs: Option<&std::collections::HashSet<(String, String)>>,
) -> Result<(), &'static str> {
    for scene in [original, &*final_scene] {
        for (_, track) in raw_scene_tracks(scene) {
            let elements = track["elements"]
                .as_array()
                .ok_or("invalid ripple elements")?;
            for element in elements {
                safe_delete_interval(element)?;
            }
        }
    }
    // Tokens stay on the draft for the whole batch, so a moved element can be
    // followed to the track it landed on even when another element reuses its
    // id. Duplicated tokens (split/paste copies) are ambiguous and fall back
    // to the legacy same-track id lookup below.
    let mut traced: std::collections::HashMap<(&str, &str), ((&'static str, usize), &Value)> =
        std::collections::HashMap::new();
    let mut ambiguous = std::collections::HashSet::new();
    for (location, track) in raw_scene_tracks(final_scene) {
        let elements = track["elements"]
            .as_array()
            .ok_or("invalid final elements")?;
        for element in elements {
            let Some(identity) = batch_element_identity(element) else {
                continue;
            };
            if ambiguous.contains(&identity) {
                continue;
            }
            if traced.insert(identity, (location, element)).is_some() {
                traced.remove(&identity);
                ambiguous.insert(identity);
            }
        }
    }
    let global_ids: std::collections::HashSet<&str> = raw_scene_tracks(final_scene)
        .flat_map(|(_, track)| track["elements"].as_array().into_iter().flatten())
        .filter_map(|element| element["id"].as_str())
        .collect();
    let mut shifts = Vec::new();
    for (old_location, old_track) in raw_scene_tracks(original) {
        let Some(track_id) = old_track["id"].as_str() else {
            continue;
        };
        let Some((location, new_track)) =
            raw_scene_tracks(final_scene).find(|(_, track)| track["id"].as_str() == Some(track_id))
        else {
            continue;
        };
        let old_elements = old_track["elements"]
            .as_array()
            .ok_or("invalid original elements")?;
        let new_elements = new_track["elements"]
            .as_array()
            .ok_or("invalid final elements")?;
        let mut vacated = Vec::new();
        for (old_index, old) in old_elements.iter().enumerate() {
            let Some(id) = old["id"].as_str() else {
                continue;
            };
            // The semantic UI snapshots tracks in a Map: duplicate IDs retain
            // the last stored record on both sides. Legacy journals keep first.
            if last_duplicate_wins
                && old_elements[old_index + 1..]
                    .iter()
                    .any(|element| element["id"].as_str() == Some(id))
            {
                continue;
            }
            if selected.is_some_and(|ids| !ids.contains(id)) {
                continue;
            }
            let (old_start, old_end) = interval(old)?;
            let traced_new =
                batch_element_identity(old).and_then(|identity| traced.get(&identity).copied());
            if let Some((matched_location, new)) = traced_new {
                // A moved element keeps its identity wherever it landed.
                // Cross-track moves never close a gap in the track they left.
                if matched_location == old_location {
                    let (_, new_end) = interval(new)?;
                    if old_end > new_end {
                        vacated.push((new_end, old_end));
                    }
                }
                continue;
            }
            let new = if last_duplicate_wins {
                new_elements
                    .iter()
                    .rfind(|element| element["id"].as_str() == Some(id))
            } else {
                new_elements
                    .iter()
                    .find(|element| element["id"].as_str() == Some(id))
            };
            if let Some(new) = new {
                let (_, new_end) = interval(new)?;
                if old_end > new_end {
                    vacated.push((new_end, old_end));
                }
            } else {
                let survives_elsewhere = raw_scene_tracks(final_scene).any(|(_, track)| {
                    track["id"].as_str() != Some(track_id)
                        && track["elements"].as_array().is_some_and(|elements| {
                            elements
                                .iter()
                                .any(|element| element["id"].as_str() == Some(id))
                        })
                });
                let moved_out = moved_source_pairs.is_some_and(|pairs| {
                    pairs
                        .iter()
                        .any(|(source, moved)| source.as_str() == track_id && moved.as_str() == id)
                });
                if !global_ids.contains(id) || (survives_elsewhere && !moved_out) {
                    vacated.push((old_start, old_end));
                }
            }
        }
        let old_identities: std::collections::HashSet<(&str, &str)> = old_elements
            .iter()
            .filter_map(batch_element_identity)
            .collect();
        let mut joined = Vec::new();
        for (index, new) in new_elements.iter().enumerate() {
            if last_duplicate_wins
                && new_elements[index + 1..]
                    .iter()
                    .any(|element| element["id"] == new["id"])
            {
                continue;
            }
            let is_new = match batch_element_identity(new) {
                Some(identity) => !old_identities.contains(&identity),
                None => !old_elements.iter().any(|old| old["id"] == new["id"]),
            };
            if is_new {
                joined.push(interval(new)?);
            }
        }
        let joined = union_intervals(joined);
        let mut freed = Vec::new();
        for (start, end) in union_intervals(vacated) {
            let mut cursor = start;
            for &(join_start, join_end) in &joined {
                if join_end <= cursor || join_start >= end {
                    continue;
                }
                if join_start > cursor {
                    freed.push((cursor, join_start));
                }
                cursor = cursor.max(join_end);
                if cursor >= end {
                    break;
                }
            }
            if cursor < end {
                freed.push((cursor, end));
            }
        }
        shifts.push((location, freed));
    }
    for (location, intervals) in shifts {
        let elements =
            raw_track_elements_mut(final_scene, location).ok_or("invalid final elements")?;
        for (start, end) in intervals.into_iter().rev() {
            let distance = end.checked_sub(start).ok_or("ripple interval overflow")?;
            for element in elements.iter_mut() {
                let current = element["startTime"]
                    .as_i64()
                    .ok_or("invalid ripple start")?;
                if current >= end {
                    element["startTime"] = Value::from(
                        current
                            .checked_sub(distance)
                            .ok_or("ripple shift overflow")?,
                    );
                }
            }
        }
    }
    Ok(())
}

fn batch_operation_parts(operation: &Value) -> Option<(&str, &Value)> {
    let object = operation.as_object()?;
    if object.len() != 2 || !object.contains_key("kind") || !object.contains_key("payload") {
        return None;
    }
    Some((object.get("kind")?.as_str()?, object.get("payload")?))
}

fn is_batch_operation_kind(kind: &str) -> bool {
    matches!(
        kind,
        "timeline.trim"
            | "timeline.resize"
            | "timeline.insert"
            | "timeline.delete"
            | "timeline.move"
            | "timeline.split"
            | "timeline.ripple-delete"
            | "timeline.add-track"
            | "timeline.duplicate"
            | "timeline.paste"
            | "timeline.remove-track"
            | "timeline.add-bookmark"
            | "timeline.edit-bookmark"
            | "timeline.set-transition"
            | "timeline.remove-transition"
            | "timeline.set-effect"
            | "timeline.remove-effect"
            | "timeline.set-mask"
            | "timeline.remove-mask"
            | "timeline.set-animation"
            | "timeline.remove-animation"
            | "timeline.set-params"
            | "timeline.set-track-state"
            | "timeline.set-element-state"
            | "timeline.toggle-source-audio"
            | "timeline.edit-effect"
            | "timeline.edit-mask"
            | "timeline.edit-transition"
            | "timeline.edit-animation"
            | "timeline.edit-retime"
            | "timeline.edit-movement"
            | "timeline.edit-element"
    )
}

fn execute_trim(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let Some(element_id) = non_empty(command["payload"]["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let payload = &command["payload"];
    let source_track = match payload.get("sourceTrackId") {
        None => None,
        Some(Value::String(id)) if !id.is_empty() => Some(id.as_str()),
        Some(_) => {
            return reject(
                "payload-invalid",
                "sourceTrackId must be a non-empty string",
            );
        }
    };
    for field in ["startTime", "duration", "trimStart", "trimEnd"] {
        if let Some(value) = payload.get(field) {
            if let Err(detail) = crate::split_domain::tick(value, field) {
                return reject("payload-invalid", &detail);
            }
        }
    }

    let close_ripple = match payload.get("ripplePolicy") {
        None => false,
        Some(Value::String(policy)) => match policy.as_str() {
            "close" => true,
            "leave" => false,
            _ => return reject("payload-invalid", "ripplePolicy must be close or leave"),
        },
        Some(_) => return reject("payload-invalid", "ripplePolicy must be close or leave"),
    };

    let Some(mut scene) = scene_payload_clone(document, &scene_id) else {
        return reject(
            "scene-not-found",
            &format!("scene {scene_id} not present in document"),
        );
    };
    if !scene.get("tracks").is_some_and(Value::is_object) {
        return reject("payload-invalid", "scene has no tracks object");
    }
    // Resolve only the edited record. Unrelated and future element vocabularies
    // must not be decoded or normalized when trimming another element.
    let tracks = &scene["tracks"];
    let target = tracks
        .get("overlay")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(index, track)| (("overlay", index), track))
        .chain(
            tracks
                .get("main")
                .into_iter()
                .map(|track| (("main", 0), track)),
        )
        .chain(
            tracks
                .get("audio")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .enumerate()
                .map(|(index, track)| (("audio", index), track)),
        )
        .filter(|(_, track)| source_track.is_none_or(|id| track["id"].as_str() == Some(id)))
        .take(if source_track.is_some() {
            1
        } else {
            usize::MAX
        })
        .find_map(|(location, track)| {
            track["elements"]
                .as_array()?
                .iter()
                .enumerate()
                .find_map(|(index, element)| {
                    (element["id"].as_str() == Some(element_id.as_str()))
                        .then_some((location, index))
                })
        });
    let Some((location, target_index)) = target else {
        return reject(
            "element-not-found",
            &format!("element not found: {element_id}"),
        );
    };
    let Some(elements) = raw_track_elements_mut(&mut scene, location) else {
        return reject("payload-invalid", "target track elements must be an array");
    };
    let target = &mut elements[target_index];
    let (original_start, original_duration) = match safe_delete_interval(target) {
        Ok(interval) => interval,
        Err(detail) => return reject("payload-invalid", detail),
    };
    let original_end = original_start + original_duration;
    let Some(object) = target.as_object_mut() else {
        return reject("payload-invalid", "trim target must be an object");
    };
    for field in ["startTime", "duration", "trimStart", "trimEnd"] {
        if let Some(value) = payload.get(field) {
            object.insert(field.into(), value.clone());
        }
    }
    let (start, duration) = match safe_delete_interval(target) {
        Ok(interval) => interval,
        Err(detail) => return reject("payload-invalid", detail),
    };
    let freed_span = original_end - (start + duration);
    if close_ripple && freed_span > 0 {
        for (index, element) in elements.iter_mut().enumerate() {
            if index == target_index || element["id"].as_str() == Some(element_id.as_str()) {
                continue;
            }
            let Some(start) = element["startTime"].as_i64() else {
                return reject(
                    "payload-invalid",
                    "ripple element startTime must be integer ticks",
                );
            };
            if start >= original_end {
                if let Err(detail) = safe_delete_interval(element) {
                    return reject("payload-invalid", detail);
                }
                element["startTime"] = Value::from(start - freed_span);
            }
        }
    }
    EditExecOutcome::Applied {
        scene_id,
        scene_payload: scene,
    }
}

fn reject(reason: &str, detail: &str) -> EditExecOutcome {
    EditExecOutcome::Rejected(EditRejection {
        reason: reason.into(),
        detail: detail.into(),
    })
}

fn non_empty(value: Option<&str>) -> Option<String> {
    match value {
        Some(text) if !text.is_empty() => Some(text.to_string()),
        _ => None,
    }
}

/// Clone the scene payload for the given scene id (the draft the
/// executor mutates; commit writes it back — rejection leaves the
/// document untouched by construction).
/// Clone the inner scene payload for the given scene id. Returns the
/// BARE scene when the persisted payload is bare, and unwraps
/// `scenePayload` when the persisted payload carries the wrapper —
/// payload-level executors operate on the scene itself.
fn scene_payload_clone(document: &Value, scene_id: &str) -> Option<Value> {
    let payload = document
        .get("scenes")?
        .as_array()?
        .iter()
        .find(|entry| entry["sceneId"].as_str() == Some(scene_id))?
        .get("payload")?;
    Some(match payload.get("scenePayload") {
        Some(inner) => inner.clone(),
        None => payload.clone(),
    })
}

/// Replace a scene in a document draft while preserving whether persisted
/// project data stores the scene bare or beneath a `scenePayload` wrapper.
fn replace_scene_payload(document: &mut Value, scene_id: &str, scene_payload: Value) -> bool {
    let Some(entries) = document.get_mut("scenes").and_then(Value::as_array_mut) else {
        return false;
    };
    let Some(entry) = entries
        .iter_mut()
        .find(|entry| entry["sceneId"].as_str() == Some(scene_id))
    else {
        return false;
    };
    let Some(payload) = entry.get_mut("payload") else {
        return false;
    };
    if let Some(inner) = payload.get_mut("scenePayload") {
        *inner = scene_payload;
    } else {
        *payload = scene_payload;
    }
    true
}

/// `timeline.insert` — decode a typed element, then splice the JSON draft
/// without re-encoding unrelated scene fields. Placement is explicit:
/// `beforeElementId` must identify an element in the selected track's
/// `elements` list (main object or overlay/audio track), not another track.
/// Anchor rejection occurs before insertion; auto-placement remains a UI concern.
fn execute_insert(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    if payload.get("placement").is_some() {
        let Some(scene) = scene_payload_clone(document, &scene_id) else {
            return reject("scene-not-found", "insert scene missing");
        };
        return match crate::insert_domain::apply(document, &scene, payload) {
            Ok((scene_payload, project_settings))
                if project_settings.as_object().is_some_and(|v| !v.is_empty()) =>
            {
                EditExecOutcome::AppliedWithSettings {
                    scene_id,
                    scene_payload,
                    project_settings,
                }
            }
            Ok((scene_payload, _)) => EditExecOutcome::Applied {
                scene_id,
                scene_payload,
            },
            Err(detail) => reject("payload-invalid", &detail),
        };
    }
    let Some(track_id) = non_empty(payload["trackId"].as_str()) else {
        return reject("payload-invalid", "trackId missing");
    };
    let Some(spec) = payload.get("element") else {
        return reject("payload-invalid", "element missing");
    };
    let element_id = spec["id"].as_str().unwrap_or_default().to_string();
    let element_type = spec["type"].as_str().unwrap_or_default();
    let mut element_json = serde_json::json!({
        "id": spec["id"],
        "name": spec.get("name").cloned().unwrap_or(serde_json::json!("")),
        "startTime": spec["startTime"],
        "duration": spec["duration"],
        "trimStart": spec["trimStart"],
        "trimEnd": spec["trimEnd"],
        "params": spec.get("params").cloned().unwrap_or(serde_json::json!({})),
        "type": element_type,
    });
    if let Some(source_duration) = spec.get("sourceDuration") {
        element_json["sourceDuration"] = source_duration.clone();
    }
    // Typed-required fields per element kind.
    match element_type {
        "video" | "image" => {
            let Some(media_id) = spec.get("mediaId").and_then(Value::as_str) else {
                return reject(
                    "payload-invalid",
                    "mediaId is required for video/image elements",
                );
            };
            element_json["mediaId"] = serde_json::json!(media_id);
        }
        "audio" => match (
            spec.get("mediaId").and_then(Value::as_str),
            spec.get("sourceUrl").and_then(Value::as_str),
        ) {
            (Some(media_id), _) => {
                element_json["sourceType"] = serde_json::json!("upload");
                element_json["mediaId"] = serde_json::json!(media_id);
            }
            (None, Some(url)) => {
                element_json["sourceType"] = serde_json::json!("library");
                element_json["sourceUrl"] = serde_json::json!(url);
            }
            (None, None) => {
                return reject(
                    "payload-invalid",
                    "audio elements need mediaId or sourceUrl",
                );
            }
        },
        "text" | "graphic" | "effect" | "template-clip" => {
            // No kind-required source fields on the wire beyond base.
        }
        other => {
            return reject("payload-invalid", &format!("unknown element type {other}"));
        }
    }
    let element: crate::schema::TimelineElement = match serde_json::from_value(element_json) {
        Ok(element) => element,
        Err(error) => {
            return reject(
                "payload-invalid",
                &format!("element decode failed: {error}"),
            );
        }
    };

    let Some(mut draft) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", &format!("scene {scene_id} not present"));
    };
    // Payload-level splice (no typed re-encode): the scene's own field
    // set survives byte-identically, matching the TS executor
    // passthrough. The element JSON itself was already validated
    // against the schema by the decode above.
    let element_json = serde_json::to_value(&element)
        .map_err(|error| {
            reject(
                "payload-invalid",
                &format!("element encode failed: {error}"),
            )
        })
        .unwrap_or(Value::Null);
    let tracks = match draft.get_mut("tracks").and_then(Value::as_object_mut) {
        Some(tracks) => tracks,
        None => return reject("payload-invalid", "scene has no tracks object"),
    };
    let main_id = tracks
        .get("main")
        .and_then(|m| m["id"].as_str())
        .unwrap_or("main")
        .to_string();
    // Main track object case + overlay/audio arrays: unified search.
    // (single mutable borrow, resolved by branch)
    let target_list: Option<&mut Vec<Value>> = if track_id == main_id {
        tracks
            .get_mut("main")
            .and_then(|main| main.get_mut("elements"))
            .and_then(Value::as_array_mut)
    } else {
        // Two-pass: locate (immutable) then borrow once.
        let mut located: Option<(&str, usize)> = None;
        for key in ["overlay", "audio"] {
            let Some(list) = tracks.get(key).and_then(Value::as_array) else {
                continue;
            };
            if let Some(index) = list
                .iter()
                .position(|t| t["id"].as_str() == Some(track_id.as_str()))
            {
                located = Some((key, index));
                break;
            }
        }
        match located {
            Some((key, index)) => tracks
                .get_mut(key)
                .and_then(Value::as_array_mut)
                .and_then(|list| list.get_mut(index))
                .and_then(|track| track.get_mut("elements"))
                .and_then(Value::as_array_mut),
            None => None,
        }
    };
    let Some(list) = target_list else {
        return reject(
            "element-not-found",
            &format!("track {track_id} not present"),
        );
    };
    if list
        .iter()
        .any(|el| el["id"].as_str() == Some(element_id.as_str()))
    {
        return reject(
            "payload-invalid",
            &format!("duplicate element id {element_id}"),
        );
    }
    // Anchors belong to the selected track's elements, not the track group.
    // Resolve before touching the draft so rejection remains atomic.
    let insert_at = if let Some(before_id) = payload.get("beforeElementId").and_then(Value::as_str)
    {
        match list
            .iter()
            .position(|element| element["id"].as_str() == Some(before_id))
        {
            Some(index) => index,
            None => {
                return reject(
                    "element-not-found",
                    &format!("anchor {before_id} not present"),
                );
            }
        }
    } else {
        list.len()
    };
    list.insert(insert_at, element_json);
    EditExecOutcome::Applied {
        scene_id,
        scene_payload: draft,
    }
}

/// `timeline.delete` — remove one element by id without decoding the scene.
fn execute_delete(document: &Value, command: &Value) -> EditExecOutcome {
    execute_raw_delete(document, command, false)
}

fn execute_raw_delete(document: &Value, command: &Value, close: bool) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let source_track_id = match payload.get("sourceTrackId") {
        None => None,
        Some(Value::String(id)) if !id.is_empty() => Some(id.as_str()),
        Some(_) => {
            return reject(
                "payload-invalid",
                "sourceTrackId must be a non-empty string",
            );
        }
    };
    let remove_connected_transitions = match payload.get("removeConnectedTransitions") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => {
            return reject(
                "payload-invalid",
                "removeConnectedTransitions must be boolean",
            );
        }
    };
    let mut scene = match scene_payload_clone(document, &scene_id) {
        Some(scene) => scene,
        None => return reject("scene-not-found", &format!("scene {scene_id} not present")),
    };
    if !scene.get("tracks").is_some_and(Value::is_object) {
        return reject("payload-invalid", "scene has no tracks object");
    }
    let source_location = if let Some(source_track_id) = source_track_id {
        match raw_scene_tracks(&scene)
            .find(|(_, track)| track["id"].as_str() == Some(source_track_id))
        {
            Some((location, _)) => Some(location),
            None => {
                return reject(
                    "element-not-found",
                    &format!("source track {source_track_id} not present"),
                );
            }
        }
    } else {
        None
    };
    let Some((target_location, target_index)) = raw_scene_tracks(&scene)
        .filter(|(location, _)| source_location.is_none_or(|source| source == *location))
        .find_map(|(location, track)| {
            let elements = track["elements"].as_array()?;
            elements.iter().enumerate().find_map(|(index, element)| {
                (element["id"].as_str() == Some(element_id.as_str())).then_some((location, index))
            })
        })
    else {
        return reject(
            "element-not-found",
            &format!("element {element_id} not present"),
        );
    };
    let Some(elements) = raw_track_elements_mut(&mut scene, target_location) else {
        return reject("payload-invalid", "target track has no elements array");
    };
    let (start, duration) = match safe_delete_interval(&elements[target_index]) {
        Ok(interval) => interval,
        Err(detail) => return reject("payload-invalid", detail),
    };
    elements.remove(target_index);
    if close {
        for element in elements.iter_mut() {
            let current = match safe_delete_interval(element) {
                Ok((current, _)) => current,
                Err(detail) => return reject("payload-invalid", detail),
            };
            if current >= start {
                let Some(next) = current.checked_sub(duration).filter(|next| *next >= 0) else {
                    return reject("payload-invalid", "ripple shift produces a negative tick");
                };
                element["startTime"] = Value::from(next);
            }
        }
    }
    if remove_connected_transitions {
        if let Err(detail) =
            remove_connected_transitions_raw(&mut scene, &element_id, source_location)
        {
            return reject("payload-invalid", detail);
        }
    }
    EditExecOutcome::Applied {
        scene_id,
        scene_payload: scene,
    }
}

/// `timeline.move` — TIME semantics with lossless raw JSON mutation.
fn execute_move(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let Some(to_track_id) = non_empty(payload["toTrackId"].as_str()) else {
        return reject("payload-invalid", "toTrackId missing");
    };
    let close_ripple = match payload.get("ripplePolicy") {
        None => false,
        Some(Value::String(policy)) => match policy.as_str() {
            "close" => true,
            "leave" => false,
            _ => return reject("payload-invalid", "ripplePolicy must be close or leave"),
        },
        Some(_) => return reject("payload-invalid", "ripplePolicy must be close or leave"),
    };
    let position = match payload.get("position").and_then(Value::as_u64) {
        Some(position) => match usize::try_from(position) {
            Ok(position) => position,
            Err(_) => return reject("payload-invalid", "position overflows platform index"),
        },
        None => usize::MAX,
    };
    let start_time = match payload.get("startTime") {
        None => None,
        Some(value) => match value.as_i64() {
            Some(value) => Some(value),
            None => return reject("payload-invalid", "startTime must be an integer"),
        },
    };
    let mut draft = match scene_payload_clone(document, &scene_id) {
        Some(scene) => scene,
        None => return reject("scene-not-found", &format!("scene {scene_id} not present")),
    };
    if !draft.get("tracks").is_some_and(Value::is_object) {
        return reject("payload-invalid", "scene has no tracks object");
    }
    let source_track_id = match payload.get("sourceTrackId") {
        None => None,
        Some(Value::String(id)) if !id.is_empty() => Some(id.as_str()),
        Some(_) => {
            return reject(
                "payload-invalid",
                "sourceTrackId must be a non-empty string",
            );
        }
    };
    let source_element_token = payload.get("sourceElementToken").and_then(Value::as_str);
    let source_element_ordinal = payload
        .get("sourceElementOrdinal")
        .and_then(Value::as_u64)
        .and_then(|ordinal| usize::try_from(ordinal).ok());
    let source = raw_scene_tracks(&draft)
        .filter(|(_, track)| {
            source_track_id.is_none_or(|source_id| track["id"].as_str() == Some(source_id))
        })
        .find_map(|(location, track)| {
            track["elements"]
                .as_array()?
                .iter()
                .enumerate()
                .find_map(|(index, element)| {
                    if element["id"].as_str() != Some(element_id.as_str()) {
                        return None;
                    }
                    let token = element.get(BATCH_ELEMENT_TOKEN).and_then(Value::as_str);
                    if source_element_token.is_some_and(|expected| token != Some(expected)) {
                        return None;
                    }
                    let ordinal =
                        token.and_then(|token| token.rsplit_once('#')?.1.parse::<usize>().ok());
                    if source_element_token.is_none()
                        && source_element_ordinal.is_some_and(|expected| ordinal != Some(expected))
                    {
                        return None;
                    }
                    Some((location, index, element))
                })
        });
    let Some((source_location, source_index, element)) = source else {
        return reject(
            "element-not-found",
            &format!("element {element_id} not present"),
        );
    };
    let target = raw_scene_tracks(&draft)
        .find(|(_, track)| track["id"].as_str() == Some(to_track_id.as_str()));
    let Some((target_location, target_track)) = target else {
        return reject(
            "element-not-found",
            &format!("track {to_track_id} not present"),
        );
    };
    if !target_track["elements"].is_array() {
        return reject("payload-invalid", "target track has no elements array");
    }
    let element_type = element["type"].as_str().unwrap_or_default();
    let target_type = target_track["type"].as_str().unwrap_or_default();
    let compatible = match target_type {
        "video" => matches!(element_type, "video" | "image" | "template-clip"),
        "graphic" => matches!(element_type, "graphic" | "sticker" | "gauge"),
        "text" | "audio" | "effect" => element_type == target_type,
        _ => false,
    };
    if !compatible {
        return reject(
            "element-not-found",
            &format!(
                "element type {element_type} is incompatible with track {to_track_id} ({target_type})"
            ),
        );
    }
    let ripple = if close_ripple && source_location == target_location {
        let Some(original_start) = element["startTime"].as_i64() else {
            return reject("payload-invalid", "element startTime must be an integer");
        };
        let Some(duration) = element["duration"].as_i64() else {
            return reject("payload-invalid", "element duration must be an integer");
        };
        let Some(original_end) = original_start.checked_add(duration) else {
            return reject("payload-invalid", "element end overflows timeline ticks");
        };
        let Some(new_end) = start_time.unwrap_or(original_start).checked_add(duration) else {
            return reject("payload-invalid", "element end overflows timeline ticks");
        };
        let Some(freed_span) = original_end.checked_sub(new_end) else {
            return reject("payload-invalid", "ripple span overflows timeline ticks");
        };
        (freed_span > 0).then_some((original_end, freed_span))
    } else {
        None
    };

    let Some(source_list) = raw_track_elements_mut(&mut draft, source_location) else {
        return reject("payload-invalid", "source track has no elements array");
    };
    let mut moved = source_list.remove(source_index);
    if let Some(start_time) = start_time {
        moved["startTime"] = Value::from(start_time);
    }
    let Some(target_list) = raw_track_elements_mut(&mut draft, target_location) else {
        return reject("payload-invalid", "target track has no elements array");
    };
    let insert_at = position.min(target_list.len());
    target_list.insert(insert_at, moved);
    if let Some((original_end, freed_span)) = ripple {
        for element in target_list {
            if element["id"].as_str() == Some(element_id.as_str()) {
                continue;
            }
            let Some(start) = element["startTime"].as_i64() else {
                continue;
            };
            if start >= original_end {
                let Some(next_start) = start.checked_sub(freed_span) else {
                    return reject("payload-invalid", "ripple shift underflows timeline ticks");
                };
                element["startTime"] = Value::from(next_start);
            }
        }
    }
    EditExecOutcome::Applied {
        scene_id,
        scene_payload: draft,
    }
}

/// Locations remain stable while moving elements; neither helper edits tracks.
fn raw_scene_tracks(scene: &Value) -> impl Iterator<Item = ((&'static str, usize), &Value)> {
    let tracks = scene.get("tracks");
    tracks
        .and_then(|tracks| tracks.get("main"))
        .into_iter()
        .map(|track| (("main", 0), track))
        .chain(["overlay", "audio"].into_iter().flat_map(move |group| {
            tracks
                .and_then(|tracks| tracks.get(group))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .enumerate()
                .map(move |(index, track)| ((group, index), track))
        }))
}

fn raw_track_elements_mut<'a>(
    scene: &'a mut Value,
    (group, index): (&str, usize),
) -> Option<&'a mut Vec<Value>> {
    let group_value = scene.get_mut("tracks")?.get_mut(group)?;
    let track = if group == "main" {
        group_value
    } else {
        group_value.as_array_mut()?.get_mut(index)?
    };
    track.get_mut("elements")?.as_array_mut()
}

fn safe_delete_interval(element: &Value) -> Result<(i64, i64), &'static str> {
    let start = element["startTime"]
        .as_i64()
        .filter(|value| (0..=MAX_SAFE_TICK).contains(value))
        .ok_or("element startTime must be a non-negative safe integer")?;
    let duration = element["duration"]
        .as_i64()
        .filter(|value| (0..=MAX_SAFE_TICK).contains(value))
        .ok_or("element duration must be a non-negative safe integer")?;
    start
        .checked_add(duration)
        .filter(|value| *value <= MAX_SAFE_TICK)
        .ok_or("element interval overflows safe timeline ticks")?;
    Ok((start, duration))
}

fn remove_connected_transitions_raw(
    scene: &mut Value,
    element_id: &str,
    target_location: Option<(&'static str, usize)>,
) -> Result<(), &'static str> {
    let tracks = scene
        .get_mut("tracks")
        .and_then(Value::as_object_mut)
        .ok_or("scene tracks must be an object")?;
    if let Some((group, index)) = target_location {
        let track = if group == "main" {
            tracks.get_mut(group)
        } else {
            tracks
                .get_mut(group)
                .and_then(Value::as_array_mut)
                .and_then(|list| list.get_mut(index))
        };
        let Some(track) = track else {
            return Err("target track not present");
        };
        remove_track_transitions(track, element_id)?;
        return Ok(());
    }
    if let Some(main) = tracks.get_mut("main") {
        remove_track_transitions(main, element_id)?;
    }
    for group in ["overlay", "audio"] {
        let Some(list) = tracks.get_mut(group).and_then(Value::as_array_mut) else {
            continue;
        };
        for track in list {
            remove_track_transitions(track, element_id)?;
        }
    }
    Ok(())
}

fn remove_track_transitions(track: &mut Value, element_id: &str) -> Result<(), &'static str> {
    let Some(transitions) = track.get_mut("transitions") else {
        return Ok(());
    };
    let Some(transitions) = transitions.as_array_mut() else {
        return Err("track transitions must be an array");
    };
    if transitions.iter().any(|transition| !transition.is_object()) {
        return Err("track transitions must contain objects");
    }
    transitions.retain(|transition| {
        transition.get("elementAId").and_then(Value::as_str) != Some(element_id)
            && transition.get("elementBId").and_then(Value::as_str) != Some(element_id)
    });
    Ok(())
}

/// `timeline.split` — lossless scene-wide raw JSON split. The domain helper
/// owns source mapping, animations, movements, and opaque field preservation.
fn execute_split(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let Some(split_at) = payload["splitAtTime"].as_i64() else {
        return reject("payload-invalid", "splitAtTime missing");
    };
    if split_at < 0 || split_at > 9_007_199_254_740_991 {
        return reject(
            "payload-invalid",
            "splitAtTime must be a non-negative safe integer",
        );
    }
    let retain_side = match payload.get("retainSide") {
        None => "both",
        Some(Value::String(side)) if matches!(side.as_str(), "both" | "left" | "right") => {
            side.as_str()
        }
        Some(_) => return reject("payload-invalid", "retainSide must be both, left, or right"),
    };
    let source_track_id = match payload.get("sourceTrackId") {
        None => None,
        Some(Value::String(track)) if !track.is_empty() => Some(track.as_str()),
        Some(_) => {
            return reject(
                "payload-invalid",
                "sourceTrackId must be a non-empty string",
            );
        }
    };
    let right_id = match payload.get("rightElementId") {
        None => format!("{element_id}::split-right"),
        Some(Value::String(id)) if !id.is_empty() => id.to_owned(),
        Some(_) => {
            return reject(
                "payload-invalid",
                "rightElementId must be a non-empty string",
            );
        }
    };
    let Some(mut scene) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", &format!("scene {scene_id} not present"));
    };
    if !scene["tracks"].is_object() {
        return reject("payload-invalid", "scene has no tracks object");
    }
    for group in ["overlay", "audio"] {
        if scene["tracks"]
            .get(group)
            .is_some_and(|tracks| !tracks.is_array())
        {
            return reject(
                "payload-invalid",
                &format!("{group} tracks must be an array"),
            );
        }
    }
    let mut occupied = std::collections::HashSet::new();
    let mut source = None;
    for (location, track) in raw_scene_tracks(&scene) {
        let Some(track_id) = track["id"].as_str().filter(|id| !id.is_empty()) else {
            return reject("payload-invalid", "track id must be a non-empty string");
        };
        let Some(elements) = track["elements"].as_array() else {
            return reject(
                "payload-invalid",
                &format!("track {track_id} has no elements array"),
            );
        };
        for (index, element) in elements.iter().enumerate() {
            let Some(id) = element["id"].as_str().filter(|id| !id.is_empty()) else {
                return reject("payload-invalid", "element id must be a string");
            };
            if !occupied.insert(id.to_owned()) {
                return reject("payload-invalid", &format!("duplicate element id {id}"));
            }
            if id == element_id {
                source = Some((location, track_id, index, element));
            }
        }
    }
    let Some((location, track_id, index, element)) = source else {
        return reject(
            "element-not-found",
            &format!("element {element_id} not present"),
        );
    };
    if let Some(expected_track) = source_track_id {
        if expected_track != track_id {
            return reject(
                "element-not-found",
                &format!("element {element_id} does not belong to source track {expected_track}"),
            );
        }
    }
    if occupied.contains(right_id.as_str()) {
        return reject(
            "payload-invalid",
            &format!("split output id {right_id} already exists"),
        );
    }
    // Omitted additive intent fields retain the source-span rule of stored
    // journals. New callers opt into the sourceDuration-aware UI domain.
    let explicit_intent = ["rightElementId", "retainSide", "sourceTrackId"]
        .iter()
        .any(|field| payload.get(*field).is_some());
    let (left, right) =
        match crate::split_domain::split_element(element, split_at, &right_id, explicit_intent) {
            Ok(result) => result,
            Err(error) => return reject("payload-invalid", &error),
        };
    let Some(elements) = raw_track_elements_mut(&mut scene, location) else {
        return reject("payload-invalid", "source track elements disappeared");
    };
    let replacement = match retain_side {
        "left" => vec![left],
        "right" => vec![right],
        _ => vec![left, right],
    };
    elements.splice(index..=index, replacement);
    EditExecOutcome::Applied {
        scene_id,
        scene_payload: scene,
    }
}

/// `timeline.ripple-delete` — raw deletion plus historical same-track gap close.
fn execute_ripple_delete(document: &Value, command: &Value) -> EditExecOutcome {
    let close = match command["payload"]["gapPolicy"].as_str() {
        Some("close") => true,
        Some("leave") => false,
        _ => return reject("payload-invalid", "gapPolicy must be close or leave"),
    };
    execute_raw_delete(document, command, close)
}

/// `timeline.add-track` preserves the legacy path when placement is omitted.
/// The opt-in `placement: "default"` mode owns names, flags and placement.
fn execute_add_track(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let track_type = payload["type"].as_str().unwrap_or_default().to_string();
    if track_type.is_empty() {
        return reject("payload-invalid", "type missing");
    }
    let Some(track_id) = non_empty(payload["trackId"].as_str()) else {
        return reject("payload-invalid", "trackId missing");
    };
    let name = payload["name"].as_str().unwrap_or("Track");
    let default_placement = match payload.get("placement") {
        None => false,
        Some(Value::String(value)) if value == "default" => true,
        Some(_) => return reject("payload-invalid", "placement must be default"),
    };
    let mut draft = match scene_payload_clone(document, &scene_id) {
        Some(json) => json,
        None => return reject("scene-not-found", &format!("scene {scene_id} not present")),
    };
    let display_index = match payload.get("displayIndex") {
        None => None,
        Some(value) => match value
            .as_u64()
            .filter(|index| *index <= 9_007_199_254_740_991)
            .and_then(|v| {
                usize::try_from(v)
                    .ok()
                    .or_else(|| default_placement.then_some(usize::MAX))
            }) {
            Some(index) => Some(index),
            None => {
                return reject(
                    "payload-invalid",
                    "displayIndex must be a safe non-negative integer",
                );
            }
        },
    };
    if raw_scene_tracks(&draft).any(|(_, track)| track["id"].as_str() == Some(track_id.as_str())) {
        return reject(
            "payload-invalid",
            &format!("track {track_id} already exists"),
        );
    }
    if default_placement {
        if let Err(detail) = crate::track_domain::add_default_track_raw(
            &mut draft,
            payload,
            &track_id,
            &track_type,
            display_index,
        ) {
            return reject("payload-invalid", detail);
        }
        return EditExecOutcome::Applied {
            scene_id,
            scene_payload: draft,
        };
    }
    let overlay_len = draft["tracks"]["overlay"].as_array().map_or(0, Vec::len);
    // Append at the payload level (no typed re-encode): the scene's
    // own field set — defaults included or omitted — survives
    // byte-identically, matching the TS executor passthrough.
    let tracks = match draft.get_mut("tracks").and_then(Value::as_object_mut) {
        Some(tracks) => tracks,
        None => return reject("payload-invalid", "scene has no tracks object"),
    };
    let group = match track_type.as_str() {
        "audio" => tracks
            .entry("audio")
            .or_insert_with(|| Value::Array(Vec::new())),
        _ => tracks
            .entry("overlay")
            .or_insert_with(|| Value::Array(Vec::new())),
    };
    let list = match group.as_array_mut() {
        Some(list) => list,
        None => return reject("payload-invalid", "track group is not an array"),
    };
    let mut track = serde_json::json!({"type":track_type,"id":track_id,"name":name,"elements":[]});
    if display_index.is_none() || track_type == "video" || track_type == "audio" {
        track["muted"] = Value::Bool(false);
    }
    if display_index.is_none() || track_type != "audio" {
        track["hidden"] = Value::Bool(false);
    }
    if let Some(index) = display_index {
        let index = if track_type == "audio" {
            index.saturating_sub(overlay_len).saturating_sub(1)
        } else {
            index
        };
        list.insert(index.min(list.len()), track);
    } else {
        list.push(track);
    }
    EditExecOutcome::Applied {
        scene_id,
        scene_payload: draft,
    }
}

/// `timeline.set-track-state` — strict, explicit lossless flag writes.
fn execute_set_track_state(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let state = match crate::track_domain::parse_track_state(&command["payload"]) {
        Ok(state) => state,
        Err(detail) => return reject("payload-invalid", detail),
    };
    let mut scene = match scene_payload_clone(document, &scene_id) {
        Some(scene) => scene,
        None => return reject("scene-not-found", &format!("scene {scene_id} not present")),
    };
    match crate::track_domain::apply_track_state_raw(&mut scene, &state) {
        Ok(true) => EditExecOutcome::Applied {
            scene_id,
            scene_payload: scene,
        },
        Ok(false) => reject("element-not-found", "track not found"),
        Err(detail) => reject("payload-invalid", detail),
    }
}

/// `timeline.remove-track` — remove a non-main track without decoding the
/// scene, preserving unknown track and element fields byte-for-byte.
fn execute_remove_track(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let Some(track_id) = non_empty(command["payload"]["trackId"].as_str()) else {
        return reject("payload-invalid", "trackId missing");
    };
    let mut draft = match scene_payload_clone(document, &scene_id) {
        Some(scene) => scene,
        None => return reject("scene-not-found", &format!("scene {scene_id} not present")),
    };
    let Some(tracks) = draft.get_mut("tracks").and_then(Value::as_object_mut) else {
        return reject("payload-invalid", "scene has no tracks object");
    };
    if tracks.get("main").and_then(|track| track["id"].as_str()) == Some(track_id.as_str()) {
        return reject(
            "element-not-found",
            &format!("track {track_id} is the main track or does not exist"),
        );
    }
    for key in ["overlay", "audio"] {
        let Some(list) = tracks.get_mut(key).and_then(Value::as_array_mut) else {
            continue;
        };
        if let Some(index) = list
            .iter()
            .position(|track| track["id"].as_str() == Some(track_id.as_str()))
        {
            list.remove(index);
            return EditExecOutcome::Applied {
                scene_id,
                scene_payload: draft,
            };
        }
    }
    reject(
        "element-not-found",
        &format!("track {track_id} is the main track or does not exist"),
    )
}

/// `timeline.add-bookmark` — one bookmark at a unique tick.
fn execute_add_bookmark(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(time) = payload["time"].as_i64() else {
        return reject("payload-invalid", "time missing");
    };
    // Wire field is `label`; the SDK Bookmark schema field is `note`.
    let bookmark = serde_json::json!({
        "time": time,
        "note": payload.get("label").cloned().unwrap_or(serde_json::Value::Null),
    });
    let bookmark: crate::schema::Bookmark = match serde_json::from_value(bookmark) {
        Ok(bookmark) => bookmark,
        Err(error) => {
            return reject(
                "payload-invalid",
                &format!("bookmark decode failed: {error}"),
            );
        }
    };
    let Some(scene_payload_json) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", &format!("scene {scene_id} not present"));
    };
    let mut scene: TScene = match crate::scene_from_payload(&scene_payload_json) {
        Ok(scene) => scene,
        Err(error) => return reject("payload-invalid", &format!("scene decode failed: {error}")),
    };
    if crate::edit::add_bookmark(&mut scene, bookmark).is_err() {
        return reject(
            "payload-invalid",
            &format!("a bookmark already exists at {time}"),
        );
    }
    match serde_json::to_value(&scene) {
        Ok(encoded) => EditExecOutcome::Applied {
            scene_id,
            scene_payload: encoded,
        },
        Err(error) => reject(
            "payload-invalid",
            &format!("scene re-encode failed: {error}"),
        ),
    }
}

/// `timeline.set-transition` — add/replace a transition between two
/// adjacent elements on a video track.
fn execute_set_transition(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(a) = non_empty(payload["elementAId"].as_str()) else {
        return reject("payload-invalid", "elementAId missing");
    };
    let Some(b) = non_empty(payload["elementBId"].as_str()) else {
        return reject("payload-invalid", "elementBId missing");
    };
    let spec = payload
        .get("transition")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    if !spec.is_object() {
        return reject("payload-invalid", "transition missing");
    }
    // Wire camelCase -> schema field names (elementAId/elementBId).
    let transition = serde_json::json!({
        "id": spec["id"],
        "type": spec["type"],
        "duration": spec["duration"],
        "params": spec.get("params").cloned().unwrap_or(serde_json::json!({})),
        "enabled": spec.get("enabled").cloned().unwrap_or(serde_json::json!(true)),
        "elementAId": a,
        "elementBId": b,
    });
    let transition: crate::schema::TrackTransition = match serde_json::from_value(transition) {
        Ok(transition) => transition,
        Err(error) => {
            return reject(
                "payload-invalid",
                &format!("transition decode failed: {error}"),
            );
        }
    };
    let Some(scene_payload_json) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", &format!("scene {scene_id} not present"));
    };
    let mut scene: TScene = match crate::scene_from_payload(&scene_payload_json) {
        Ok(scene) => scene,
        Err(error) => return reject("payload-invalid", &format!("scene decode failed: {error}")),
    };
    if crate::edit::set_transition(&mut scene, &a, &b, transition).is_err() {
        return reject(
            "element-not-found",
            &format!("elements {a}/{b} must be adjacent on the same video track"),
        );
    }
    match serde_json::to_value(&scene) {
        Ok(encoded) => EditExecOutcome::Applied {
            scene_id,
            scene_payload: encoded,
        },
        Err(error) => reject(
            "payload-invalid",
            &format!("scene re-encode failed: {error}"),
        ),
    }
}

/// `timeline.remove-transition` — drop the transition between two
/// elements.
fn execute_remove_transition(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(a) = non_empty(payload["elementAId"].as_str()) else {
        return reject("payload-invalid", "elementAId missing");
    };
    let Some(b) = non_empty(payload["elementBId"].as_str()) else {
        return reject("payload-invalid", "elementBId missing");
    };
    let Some(scene_payload_json) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", &format!("scene {scene_id} not present"));
    };
    let mut scene: TScene = match crate::scene_from_payload(&scene_payload_json) {
        Ok(scene) => scene,
        Err(error) => return reject("payload-invalid", &format!("scene decode failed: {error}")),
    };
    if crate::edit::remove_transition(&mut scene, &a, &b).is_err() {
        return reject(
            "element-not-found",
            &format!("no transition between {a} and {b}"),
        );
    }
    match serde_json::to_value(&scene) {
        Ok(encoded) => EditExecOutcome::Applied {
            scene_id,
            scene_payload: encoded,
        },
        Err(error) => reject(
            "payload-invalid",
            &format!("scene re-encode failed: {error}"),
        ),
    }
}

/// Element-scoped effect/mask operations (v1.2): the element JSON's
/// `effects` / `masks` arrays are managed at the payload level — set
/// replaces-or-appends by id (idempotent toggle/update coverage),
/// remove drops by id.
#[derive(Clone, Copy)]
enum Scoped {
    SetEffect,
    RemoveEffect,
    SetMask,
    RemoveMask,
}

fn execute_element_scoped(document: &Value, command: &Value, scoped: Scoped) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let (list_key, body_key, body, id_to_remove): (&str, &str, Option<&Value>, Option<&str>) =
        match scoped {
            Scoped::SetEffect => ("effects", "effect", payload.get("effect"), None),
            Scoped::RemoveEffect => ("effects", "", None, payload["effectId"].as_str()),
            Scoped::SetMask => ("masks", "mask", payload.get("mask"), None),
            Scoped::RemoveMask => ("masks", "", None, payload["maskId"].as_str()),
        };
    let removing = id_to_remove.is_some();
    if !removing && body.is_none() {
        return reject("payload-invalid", &format!("{body_key} missing"));
    }

    let Some(scene_payload_json) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", &format!("scene {scene_id} not present"));
    };
    let mut scene: TScene = match crate::scene_from_payload(&scene_payload_json) {
        Ok(scene) => scene,
        Err(error) => return reject("payload-invalid", &format!("scene decode failed: {error}")),
    };
    if scene.element_anchor(&element_id).is_none() {
        return reject(
            "element-not-found",
            &format!("element {element_id} not present"),
        );
    }
    // Element-level edit via the typed scene: rebuild the element's
    // JSON, adjust the list, re-decode (kind fields preserved).
    let anchor = scene.element_anchor(&element_id).expect("checked");
    let track_id = anchor.track_id.clone();
    let Some(track) = scene.track_mut(&track_id) else {
        return reject("element-not-found", &format!("track {track_id} vanished"));
    };
    let elements = track.elements_mut();
    let index = elements
        .iter()
        .position(|element| element.base().id == element_id)
        .unwrap_or_default();
    let mut element_json = match serde_json::to_value(&elements[index]) {
        Ok(value) => value,
        Err(error) => {
            return reject(
                "payload-invalid",
                &format!("element encode failed: {error}"),
            );
        }
    };
    let target_id = if removing {
        id_to_remove.unwrap_or_default().to_string()
    } else {
        body.and_then(|b| b["id"].as_str())
            .unwrap_or_default()
            .to_string()
    };
    let mut list = element_json
        .get(list_key)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let body_value = body.cloned().unwrap_or(Value::Null);
    match scoped {
        Scoped::SetEffect | Scoped::SetMask => {
            // Replace-or-append by id.
            list.retain(|entry| entry["id"].as_str() != Some(target_id.as_str()));
            list.push(body_value);
        }
        Scoped::RemoveEffect | Scoped::RemoveMask => {
            let before = list.len();
            list.retain(|entry| entry["id"].as_str() != Some(target_id.as_str()));
            if list.len() == before {
                let kind_name = if matches!(scoped, Scoped::RemoveEffect) {
                    "effect"
                } else {
                    "mask"
                };
                return reject(
                    "element-not-found",
                    &format!("{kind_name} {target_id} not present on element {element_id}"),
                );
            }
        }
    }
    element_json[list_key] = Value::Array(list);
    let replacement: crate::schema::TimelineElement = match serde_json::from_value(element_json) {
        Ok(element) => element,
        Err(error) => {
            return reject(
                "payload-invalid",
                &format!("element decode failed: {error}"),
            );
        }
    };
    elements[index] = replacement;
    match serde_json::to_value(&scene) {
        Ok(encoded) => EditExecOutcome::Applied {
            scene_id,
            scene_payload: encoded,
        },
        Err(error) => reject(
            "payload-invalid",
            &format!("scene re-encode failed: {error}"),
        ),
    }
}

/// `timeline.set-animation` — replace the element's animations map
/// entry for `propertyPath` with the passthrough keyframes array.
fn execute_set_animation(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let Some(property_path) = non_empty(payload["propertyPath"].as_str()) else {
        return reject("payload-invalid", "propertyPath missing");
    };
    let Some(keyframes) = payload.get("keyframes").and_then(Value::as_array) else {
        return reject("payload-invalid", "keyframes must be an array");
    };
    edit_element_animations(
        document,
        &scene_id,
        &element_id,
        &property_path,
        Some(keyframes),
    )
}

/// `timeline.remove-animation` — delete the map entry.
fn execute_remove_animation(document: &Value, command: &Value) -> EditExecOutcome {
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let Some(property_path) = non_empty(payload["propertyPath"].as_str()) else {
        return reject("payload-invalid", "propertyPath missing");
    };
    edit_element_animations(document, &scene_id, &element_id, &property_path, None)
}

fn edit_element_animations(
    document: &Value,
    scene_id: &str,
    element_id: &str,
    property_path: &str,
    keyframes: Option<&Vec<Value>>,
) -> EditExecOutcome {
    let Some(scene_payload_json) = scene_payload_clone(document, scene_id) else {
        return reject("scene-not-found", &format!("scene {scene_id} not present"));
    };
    let mut scene: TScene = match crate::scene_from_payload(&scene_payload_json) {
        Ok(scene) => scene,
        Err(error) => return reject("payload-invalid", &format!("scene decode failed: {error}")),
    };
    if scene.element_anchor(element_id).is_none() {
        return reject(
            "element-not-found",
            &format!("element {element_id} not present"),
        );
    }
    let anchor = scene.element_anchor(element_id).expect("checked");
    let track_id = anchor.track_id.clone();
    let Some(track) = scene.track_mut(&track_id) else {
        return reject("element-not-found", &format!("track {track_id} vanished"));
    };
    let elements = track.elements_mut();
    let index = elements
        .iter()
        .position(|element| element.base().id == element_id)
        .unwrap_or_default();
    let mut element_json = match serde_json::to_value(&elements[index]) {
        Ok(value) => value,
        Err(error) => {
            return reject(
                "payload-invalid",
                &format!("element encode failed: {error}"),
            );
        }
    };
    let mut animations = element_json
        .get("animations")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    match keyframes {
        Some(frames) => {
            animations.insert(property_path.to_string(), Value::Array(frames.clone()));
        }
        None => {
            let removed = animations.remove(property_path).is_some();
            if !removed {
                return reject(
                    "element-not-found",
                    &format!(
                        "animation channel {property_path} not present on element {element_id}"
                    ),
                );
            }
        }
    }
    element_json["animations"] = Value::Object(animations.clone());
    let replacement: crate::schema::TimelineElement = match serde_json::from_value(element_json) {
        Ok(element) => element,
        Err(error) => {
            return reject(
                "payload-invalid",
                &format!("element decode failed: {error}"),
            );
        }
    };
    elements[index] = replacement;
    match serde_json::to_value(&scene) {
        Ok(encoded) => EditExecOutcome::Applied {
            scene_id: scene_id.to_string(),
            scene_payload: encoded,
        },
        Err(error) => reject(
            "payload-invalid",
            &format!("scene re-encode failed: {error}"),
        ),
    }
}

/// `timeline.set-params`; legacy commands retain the typed oracle path, while
/// source-guarded/mode commands use lossless raw JSON mutation.
fn execute_set_params(document: &Value, command: &Value) -> EditExecOutcome {
    let payload = &command["payload"];
    if payload.get("mode").is_some() || payload.get("sourceTrackId").is_some() {
        let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
            return reject("payload-invalid", "sceneId missing");
        };
        let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
            return reject("payload-invalid", "elementId missing");
        };
        let Some(patch) = payload.get("params").and_then(Value::as_object) else {
            return reject("payload-invalid", "params must be an object");
        };
        if let Err(detail) = crate::params_domain::validate_params(patch) {
            return reject("payload-invalid", detail);
        }
        let mode = match payload.get("mode") {
            Some(Value::String(mode)) if mode == "merge" || mode == "replace" => mode == "replace",
            Some(_) => return reject("payload-invalid", "mode must be merge or replace"),
            None => false,
        };
        let source = match payload.get("sourceTrackId") {
            None => None,
            Some(Value::String(value)) if !value.is_empty() => Some(value.as_str()),
            _ => return reject("payload-invalid", "sourceTrackId must be non-empty"),
        };
        let Some(mut scene) = scene_payload_clone(document, &scene_id) else {
            return reject("scene-not-found", &format!("scene {scene_id} not present"));
        };
        if let Err(detail) =
            crate::params_domain::apply_params_raw(&mut scene, &element_id, patch, mode, source)
        {
            let reason = if detail == "element not found" || detail.starts_with("sourceTrackId") {
                "element-not-found"
            } else {
                "payload-invalid"
            };
            return reject(reason, detail);
        }
        return EditExecOutcome::Applied {
            scene_id,
            scene_payload: scene,
        };
    }
    let Some(scene_id) = non_empty(command["sceneId"].as_str()) else {
        return reject("payload-invalid", "sceneId missing");
    };
    let payload = &command["payload"];
    let Some(element_id) = non_empty(payload["elementId"].as_str()) else {
        return reject("payload-invalid", "elementId missing");
    };
    let Some(patch) = payload.get("params").and_then(Value::as_object) else {
        return reject("payload-invalid", "params must be an object");
    };
    let Some(scene_payload_json) = scene_payload_clone(document, &scene_id) else {
        return reject("scene-not-found", &format!("scene {scene_id} not present"));
    };
    let mut scene: TScene = match crate::scene_from_payload(&scene_payload_json) {
        Ok(scene) => scene,
        Err(error) => return reject("payload-invalid", &format!("scene decode failed: {error}")),
    };
    let mut sdk_patch = std::collections::BTreeMap::new();
    for (key, value) in patch {
        sdk_patch.insert(key.clone(), value.clone());
    }
    if crate::edit::set_param(&mut scene, &element_id, sdk_patch).is_err() {
        return reject(
            "element-not-found",
            &format!("element {element_id} not present"),
        );
    }
    match serde_json::to_value(&scene) {
        Ok(encoded) => EditExecOutcome::Applied {
            scene_id,
            scene_payload: encoded,
        },
        Err(error) => reject(
            "payload-invalid",
            &format!("scene re-encode failed: {error}"),
        ),
    }
}

/// Convenience wrapper hosts use to bridge the pure dispatch into
/// their executor impl: returns `Ok((scene_id, scene_payload))` or
/// `Err((reason, detail))` tuple shapes without importing the enum.
pub fn execute_edit_pair(
    document: &Value,
    command: &Value,
) -> Result<(String, Value), (String, String)> {
    match execute_edit_on_document(document, command) {
        EditExecOutcome::Applied {
            scene_id,
            scene_payload,
        } => Ok((scene_id, scene_payload)),
        EditExecOutcome::AppliedWithSettings {
            scene_id,
            scene_payload,
            ..
        } => Ok((scene_id, scene_payload)),
        EditExecOutcome::Rejected(rejection) => Err((rejection.reason, rejection.detail)),
    }
}

#[cfg(test)]
mod semantic_animation_tests {
    use super::*;
    use serde_json::json;

    fn video(id: &str, start: i64, duration: i64) -> Value {
        json!({"id":id,"type":"video","startTime":start,"duration":duration,"trimStart":0,"trimEnd":0,"sourceDuration":duration,"params":{"opacity":0.25,"future":{"keep":true}},"opaque":{"nested":[1,true]},"animations":{"opacity":{"keys":[{"id":"start","time":0,"value":0.25,"segmentToNext":"linear","tangentMode":"flat"},{"id":"ordinary","time":duration,"value":1,"segmentToNext":"linear","tangentMode":"flat"}]}}})
    }

    fn document(elements: Vec<Value>) -> Value {
        json!({"scenes":[{"sceneId":"scene","payload":{"scenePayload":{"id":"scene","futureScene":{"keep":true},"tracks":{"main":{"id":"source","futureTrack":[1,2],"elements":elements},"overlay":[{"id":"other","elements":[video("e",200,100)]}],"audio":[]}},"wrapperExtension":7}}]})
    }

    fn retime(action: &str, extra: Value) -> Value {
        let mut payload =
            json!({"payloadVersion":1,"sourceTrackId":"source","elementId":"e","action":action});
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        payload
    }

    fn animation(action: &str, extra: Value) -> Value {
        let mut payload = retime(
            action,
            json!({"propertyPath":"opacity","descriptor":{"version":1,"target":{"kind":"element-param","elementType":"video","paramKey":"opacity"},"codec":"scalar-number-v1","value":{"type":"number","defaultValue":1,"min":0,"max":1,"step":0.01}}}),
        );
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        payload
    }

    fn command(kind: &str, payload: Value) -> Value {
        json!({"kind":kind,"commandId":"operation","sceneId":"scene","payload":payload})
    }

    fn applied(document: &Value, command: Value) -> Value {
        match execute_edit_on_document(document, &command) {
            EditExecOutcome::Applied {
                scene_id,
                scene_payload,
            } => {
                assert_eq!(scene_id, "scene");
                scene_payload
            }
            other => panic!("expected applied outcome, got {other:?}"),
        }
    }

    fn rejected(document: &Value, command: Value, reason: &str) {
        let before = document.clone();
        match execute_edit_on_document(document, &command) {
            EditExecOutcome::Rejected(error) => {
                assert_eq!(error.reason, reason, "{}", error.detail)
            }
            other => panic!("expected rejection, got {other:?}"),
        }
        assert_eq!(document, &before);
    }

    #[test]
    fn all_source_duplicates_edit_from_original_and_other_track_stays_raw() {
        let original = document(vec![video("e", 0, 100), video("e", 120, 200)]);
        let scene = applied(
            &original,
            command(
                "timeline.edit-retime",
                retime("set-constant", json!({"rate":2})),
            ),
        );
        let raw = scene_payload_clone(&original, "scene").unwrap();
        assert_eq!(scene["tracks"]["main"]["elements"][0]["duration"], 50);
        assert_eq!(scene["tracks"]["main"]["elements"][1]["duration"], 100);
        assert_eq!(scene["tracks"]["overlay"], raw["tracks"]["overlay"]);
        assert_eq!(scene["futureScene"], raw["futureScene"]);
        assert_eq!(
            scene["tracks"]["main"]["futureTrack"],
            raw["tracks"]["main"]["futureTrack"]
        );
        for element in scene["tracks"]["main"]["elements"].as_array().unwrap() {
            assert_eq!(element["opaque"], json!({"nested":[1,true]}));
        }
    }

    #[test]
    fn raw_animation_simple_action_and_missing_key_have_public_outcomes() {
        let original = document(vec![video("e", 0, 100)]);
        let payload = animation("clear-path", json!({"baseValue":0.75}));
        let scene = applied(&original, command("timeline.edit-animation", payload));
        assert_eq!(
            scene["tracks"]["main"]["elements"][0]["params"]["opacity"],
            0.75
        );
        assert!(scene["tracks"]["main"]["elements"][0]["animations"]
            .get("opacity")
            .is_none());
        rejected(
            &original,
            command(
                "timeline.edit-animation",
                animation(
                    "move-keys",
                    json!({"moves":[{"keyframeId":"missing","time":1}]}),
                ),
            ),
            "element-not-found",
        );
        rejected(
            &original,
            command(
                "timeline.edit-retime",
                retime(
                    "remove-points",
                    json!({"keyframeIds":["missing"],"sampleTime":0}),
                ),
            ),
            "element-not-found",
        );
    }

    #[test]
    fn late_unsupported_duplicate_rolls_back_and_source_binding_is_explicit() {
        let mut unsupported = video("e", 120, 100);
        unsupported["type"] = json!("text");
        let original = document(vec![video("e", 0, 100), unsupported]);
        rejected(
            &original,
            command(
                "timeline.edit-retime",
                retime("set-constant", json!({"rate":2})),
            ),
            "payload-invalid",
        );
        let mut payload = retime("clear", json!({}));
        payload["sourceTrackId"] = json!("missing");
        rejected(
            &original,
            command("timeline.edit-retime", payload),
            "element-not-found",
        );
        let mut missing_scene = command("timeline.edit-retime", retime("clear", json!({})));
        missing_scene["sceneId"] = json!("missing");
        rejected(&original, missing_scene, "scene-not-found");
        let mut no_seed = command("timeline.edit-retime", retime("clear", json!({})));
        no_seed["commandId"] = json!("");
        rejected(&original, no_seed, "payload-invalid");
    }

    #[test]
    fn standalone_close_only_closes_freed_tail_and_growth_never_pushes() {
        let original = document(vec![video("e", 0, 100), video("following", 150, 10)]);
        for (rate, ripple, expected) in [(2, "close", 100), (2, "leave", 150)] {
            let scene = applied(
                &original,
                command(
                    "timeline.edit-retime",
                    retime("set-constant", json!({"rate":rate,"ripple":ripple})),
                ),
            );
            assert_eq!(
                scene["tracks"]["main"]["elements"][1]["startTime"],
                expected
            );
        }
        let scene = applied(
            &original,
            command(
                "timeline.edit-retime",
                retime("set-constant", json!({"rate":0.5,"ripple":"close"})),
            ),
        );
        assert_eq!(scene["tracks"]["main"]["elements"][1]["startTime"], 150);
    }

    #[test]
    fn duplicate_ripple_diff_uses_last_stored_baseline_only_for_new_kinds() {
        let original = document(vec![
            video("e", 0, 100),
            video("e", 0, 200),
            video("following", 250, 10),
        ]);
        let scene = applied(
            &original,
            command(
                "timeline.edit-retime",
                retime("set-constant", json!({"rate":2,"ripple":"close"})),
            ),
        );
        assert_eq!(scene["tracks"]["main"]["elements"][2]["startTime"], 150);
    }

    fn batch(operations: Vec<Value>, policy: Option<&str>) -> Value {
        let mut payload = json!({"payloadVersion":1,"operations":operations});
        if let Some(policy) = policy {
            payload["ripplePolicy"] = json!(policy);
        }
        command("timeline.batch", payload)
    }

    #[test]
    fn mixed_batch_is_sequential_but_ripple_compares_original_to_final_once() {
        let original = document(vec![video("e", 0, 100), video("following", 150, 10)]);
        let operations = vec![
            json!({"kind":"timeline.edit-animation","payload":animation("clear-path",json!({"baseValue":0.8}))}),
            json!({"kind":"timeline.edit-retime","payload":retime("set-constant",json!({"rate":4,"ripple":"close"}))}),
            json!({"kind":"timeline.edit-retime","payload":retime("set-constant",json!({"rate":2,"ripple":"close"}))}),
        ];
        for (policy, expected) in [(None, 100), (Some("close"), 100), (Some("leave"), 150)] {
            let scene = applied(&original, batch(operations.clone(), policy));
            assert_eq!(scene["tracks"]["main"]["elements"][0]["duration"], 50);
            assert_eq!(
                scene["tracks"]["main"]["elements"][0]["params"]["opacity"],
                0.8
            );
            assert_eq!(
                scene["tracks"]["main"]["elements"][1]["startTime"],
                expected
            );
        }
    }

    #[test]
    fn batch_speed_edits_keep_sequential_dependency_loss_and_validate_overridden_policy() {
        let original = document(vec![video("e", 0, 100)]);
        let operations = vec![
            json!({"kind":"timeline.edit-retime","payload":retime("set-constant",json!({"rate":4}))}),
            json!({"kind":"timeline.edit-retime","payload":retime("set-constant",json!({"rate":1}))}),
        ];
        let scene = applied(&original, batch(operations, None));
        let keys = &scene["tracks"]["main"]["elements"][0]["animations"]["opacity"]["keys"];
        assert!(!keys
            .as_array()
            .unwrap()
            .iter()
            .any(|key| key["id"] == "ordinary"));
        let invalid = vec![
            json!({"kind":"timeline.edit-retime","payload":retime("clear",json!({"ripple":"invalid"}))}),
        ];
        rejected(&original, batch(invalid, Some("leave")), "payload-invalid");
        let rollback = vec![
            json!({"kind":"timeline.edit-animation","payload":animation("clear-path",json!({"baseValue":0.8}))}),
            json!({"kind":"timeline.edit-retime","payload":retime("move-points",json!({"moves":[{"keyframeId":"missing","time":2}]}))}),
        ];
        rejected(&original, batch(rollback, None), "element-not-found");
    }

    #[test]
    fn unchanged_raw_action_returns_same_payload_without_owning_history() {
        let mut element = video("e", 0, 100);
        element.as_object_mut().unwrap().remove("animations");
        let original = document(vec![element]);
        let scene = applied(
            &original,
            command(
                "timeline.edit-animation",
                animation("clear-path", json!({})),
            ),
        );
        assert_eq!(scene, scene_payload_clone(&original, "scene").unwrap());
    }

    #[test]
    fn late_malformed_animation_duplicate_and_unsafe_duration_reject_atomically() {
        let mut malformed = video("e", 120, 100);
        malformed["params"] = json!(null);
        let original = document(vec![video("e", 0, 100), malformed]);
        rejected(
            &original,
            command(
                "timeline.edit-animation",
                animation("clear-path", json!({"baseValue":0.5})),
            ),
            "payload-invalid",
        );
        let original = document(vec![video("e", MAX_SAFE_TICK - 100, 100)]);
        rejected(
            &original,
            command(
                "timeline.edit-retime",
                retime("set-constant", json!({"rate":0.5})),
            ),
            "payload-invalid",
        );
    }

    #[test]
    fn all_edited_elements_can_shift_and_semantic_actions_never_prune_tracks() {
        let mut original = document(vec![video("e", 0, 100), video("f", 150, 100)]);
        original["scenes"][0]["payload"]["scenePayload"]["tracks"]["audio"] =
            json!([{"id":"empty","elements":[],"extension":true}]);
        let mut second = retime("set-constant", json!({"rate":2}));
        second["elementId"] = json!("f");
        let operations = vec![
            json!({"kind":"timeline.edit-retime","payload":retime("set-constant",json!({"rate":2}))}),
            json!({"kind":"timeline.edit-retime","payload":second}),
        ];
        let scene = applied(&original, batch(operations, Some("close")));
        assert_eq!(scene["tracks"]["main"]["elements"][1]["startTime"], 100);
        assert_eq!(
            scene["tracks"]["audio"],
            json!([{"id":"empty","elements":[],"extension":true}])
        );
    }

    #[test]
    fn grouped_speed_paste_enforces_dependencies_only_after_final_point_plan() {
        let original = document(vec![video("e", 0, 100), video("following", 150, 10)]);
        let payload = retime(
            "paste",
            json!({"ripple":"close","items":[
                {"propertyPath":"retime.speed","keyframeId":"first","time":0,"sourceTime":0,"value":4},
                {"propertyPath":"retime.speed","keyframeId":"final","time":0,"sourceTime":0,"value":1}
            ]}),
        );
        let scene = applied(&original, command("timeline.edit-animation", payload));
        assert_eq!(scene["tracks"]["main"]["elements"][0]["duration"], 100);
        assert_eq!(scene["tracks"]["main"]["elements"][1]["startTime"], 150);
        assert!(
            scene["tracks"]["main"]["elements"][0]["animations"]["opacity"]["keys"]
                .as_array()
                .unwrap()
                .iter()
                .any(|key| key["id"] == "ordinary")
        );
    }
}

fn annotate_batch_element_tokens(scene: &mut Value) {
    let Some(tracks) = scene.get_mut("tracks").and_then(Value::as_object_mut) else {
        return;
    };
    let annotate = |track: &mut Value| {
        let track_id = track["id"].as_str().unwrap_or_default().to_owned();
        let Some(elements) = track.get_mut("elements").and_then(Value::as_array_mut) else {
            return;
        };
        let mut ordinals = std::collections::HashMap::<String, usize>::new();
        for element in elements {
            let Some(id) = element["id"].as_str() else {
                continue;
            };
            let ordinal = ordinals.entry(id.to_owned()).or_default();
            let ordinal_value = *ordinal;
            if let Some(object) = element.as_object_mut() {
                object.insert(
                    BATCH_ELEMENT_TOKEN.to_owned(),
                    Value::from(format!("{track_id}#{ordinal_value}")),
                );
            }
            *ordinal += 1;
        }
    };
    if let Some(main) = tracks.get_mut("main") {
        annotate(main);
    }
    for group in ["overlay", "audio"] {
        if let Some(list) = tracks.get_mut(group).and_then(Value::as_array_mut) {
            for track in list {
                annotate(track);
            }
        }
    }
}

fn strip_batch_element_tokens(scene: &mut Value) {
    let Some(tracks) = scene.get_mut("tracks").and_then(Value::as_object_mut) else {
        return;
    };
    let strip = |track: &mut Value| {
        if let Some(elements) = track.get_mut("elements").and_then(Value::as_array_mut) {
            for element in elements {
                if let Some(object) = element.as_object_mut() {
                    object.remove(BATCH_ELEMENT_TOKEN);
                }
            }
        }
    };
    if let Some(main) = tracks.get_mut("main") {
        strip(main);
    }
    for group in ["overlay", "audio"] {
        if let Some(list) = tracks.get_mut(group).and_then(Value::as_array_mut) {
            for track in list {
                strip(track);
            }
        }
    }
}
