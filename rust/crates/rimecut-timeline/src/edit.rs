//! Fine-grained timeline edit operations — the SDK's editing vocabulary
//! (docs/rimecut-cli-for-agent.md §2.3, §4 D1).
//!
//! Every operation is a **pure function over `TScene`**: no session, no
//! async, no I/O. Hosts (CLI transport, in-process invoke) sequence them
//! and own persistence via `project.upsert-scene` / `project.commit-timeline`
//! — the SDK never writes the document directly.
//!
//! Operations mirror the verb vocabulary the agent tools already use
//! (`apps/web/src/lib/ai/tools/element/*`): add/remove elements, move,
//! trim, param patch. Placement policy (auto-track choice, overlap
//! resolution) is the host's scene-builder concern and stays out of the
//! contract on purpose.

use crate::schema::{
    Bookmark, ElementAnchor, ElementParamValues, TScene, TimelineElement, TimelineTrack,
    TrackTransition,
};
use crate::{MediaTime, TimelineError};

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/// Insert an element into a track. Append when `before_element_id` is
/// `None`; otherwise insert immediately before the anchor element.
///
/// `start_time` / `duration` / `trim_start` live on the element itself
/// (scene-absolute ticks); this function only places the list entry.
pub fn add_element(
    scene: &mut TScene,
    track_id: &str,
    element: TimelineElement,
    before_element_id: Option<&str>,
) -> Result<ElementAnchor, TimelineError> {
    if scene.track(track_id).is_none() {
        return Err(TimelineError::TrackNotFound {
            id: track_id.into(),
        });
    }
    let id = element.base().id.to_string();
    if scene.element_anchor(&id).is_some() {
        return Err(TimelineError::DuplicateElementId { id });
    }
    let insert_at = match before_element_id {
        None => usize::MAX,
        Some(anchor_id) => {
            let anchor = scene
                .element_anchor(anchor_id)
                .ok_or(TimelineError::ElementNotFound {
                    id: anchor_id.into(),
                })?;
            if anchor.track_id != track_id {
                return Err(TimelineError::ElementTrackMismatch {
                    element_id: anchor_id.into(),
                    track_id: track_id.into(),
                    track_type: scene
                        .track(track_id)
                        .map(|t| t.type_tag())
                        .unwrap_or("")
                        .into(),
                });
            }
            anchor.index
        }
    };
    let Some(track) = scene.track_mut(track_id) else {
        return Err(TimelineError::TrackNotFound {
            id: track_id.into(),
        });
    };
    let elements = track.elements_mut();
    let insert_at = insert_at.min(elements.len());
    elements.insert(insert_at, element);
    Ok(ElementAnchor {
        track_id: track_id.to_string(),
        index: insert_at,
    })
}

/// Remove an element by id. Returns the removed element (hosts embed it
/// in the inverse operation / undo record).
pub fn remove_element(
    scene: &mut TScene,
    element_id: &str,
) -> Result<TimelineElement, TimelineError> {
    let anchor = scene
        .element_anchor(element_id)
        .ok_or(TimelineError::ElementNotFound {
            id: element_id.into(),
        })?;
    let Some(track) = scene.track_mut(&anchor.track_id) else {
        return Err(TimelineError::TrackNotFound {
            id: anchor.track_id.clone(),
        });
    };
    let elements = track.elements_mut();
    let index = anchor.index.min(elements.len().saturating_sub(1));
    if elements.get(index).map(|e| e.base().id.as_str()) != Some(element_id) {
        return Err(TimelineError::ElementNotFound {
            id: element_id.into(),
        });
    }
    Ok(elements.remove(index))
}

/// Move an element within its track or across tracks.
///
/// `position` semantics match TS splice: index in the target track's
/// element list **after** removal when moving within the same track.
pub fn move_element(
    scene: &mut TScene,
    element_id: &str,
    target_track_id: &str,
    position: usize,
) -> Result<ElementAnchor, TimelineError> {
    if scene.track(target_track_id).is_none() {
        return Err(TimelineError::TrackNotFound {
            id: target_track_id.into(),
        });
    }
    let anchor = scene
        .element_anchor(element_id)
        .ok_or(TimelineError::ElementNotFound {
            id: element_id.into(),
        })?;
    let moved = anchor.track_id;
    let element = remove_element(scene, element_id)?;
    let target_type = scene
        .track(target_track_id)
        .map(|t| t.type_tag())
        .unwrap_or("");
    let element_type = element.type_tag();
    let compatible = match target_type {
        "video" => matches!(element_type, "video" | "image" | "template-clip"),
        "text" => element_type == "text",
        "audio" => element_type == "audio",
        "graphic" => matches!(element_type, "graphic" | "sticker"),
        "effect" => element_type == "effect",
        _ => false,
    };
    if !compatible {
        // restore the element before failing: hosts expect edit ops to be
        // transactional (all-or-nothing)
        let Some(track) = scene.track_mut(&moved) else {
            return Err(TimelineError::TrackNotFound { id: moved.clone() });
        };
        track.elements_mut().insert(anchor.index, element);
        return Err(TimelineError::ElementTrackMismatch {
            element_id: element_id.into(),
            track_id: target_track_id.into(),
            track_type: target_type.to_string(),
        });
    }
    let Some(track) = scene.track_mut(target_track_id) else {
        return Err(TimelineError::TrackNotFound {
            id: target_track_id.into(),
        });
    };
    let elements = track.elements_mut();
    let insert_at = position.min(elements.len());
    elements.insert(insert_at, element);
    Ok(ElementAnchor {
        track_id: target_track_id.to_string(),
        index: insert_at,
    })
}

/// Trim edit: set `start_time` / `duration` / `trim_start` / `trim_end`
/// in one atomic operation. `None` fields keep their current value.
pub fn trim_element(
    scene: &mut TScene,
    element_id: &str,
    start_time: Option<MediaTime>,
    duration: Option<MediaTime>,
    trim_start: Option<MediaTime>,
    trim_end: Option<MediaTime>,
) -> Result<(), TimelineError> {
    let Some(element) = scene.element_mut(element_id) else {
        return Err(TimelineError::ElementNotFound {
            id: element_id.into(),
        });
    };
    let base = element.base_mut();
    if let Some(start) = start_time {
        base.start_time = start;
    }
    if let Some(duration) = duration {
        if duration < 0 {
            return Err(TimelineError::InvalidTimes {
                element_id: element_id.into(),
                reason: "duration must be >= 0".into(),
            });
        }
        base.duration = duration;
    }
    if let Some(trim) = trim_start {
        if trim < 0 {
            return Err(TimelineError::InvalidTimes {
                element_id: element_id.into(),
                reason: "trim_start must be >= 0".into(),
            });
        }
        base.trim_start = trim;
    }
    if let Some(trim) = trim_end {
        base.trim_end = trim;
    }
    Ok(())
}

/// Merge `patch` into an element's `params` map (`Record<string, number |
/// string | boolean>`). Existing keys are overwritten; a `null` value
/// deletes the key.
pub fn set_param(
    scene: &mut TScene,
    element_id: &str,
    patch: ElementParamValues,
) -> Result<(), TimelineError> {
    let Some(element) = scene.element_mut(element_id) else {
        return Err(TimelineError::ElementNotFound {
            id: element_id.into(),
        });
    };
    let params = element.params_mut();
    for (key, value) in patch {
        if value.is_null() {
            params.remove(&key);
        } else {
            params.insert(key, value);
        }
    }
    Ok(())
}

/// Add / replace a transition between two adjacent elements on a video
/// track. The pair must live on the same video track.
pub fn set_transition(
    scene: &mut TScene,
    element_a_id: &str,
    element_b_id: &str,
    transition: TrackTransition,
) -> Result<(), TimelineError> {
    let a_track = scene
        .element_anchor(element_a_id)
        .map(|a| a.track_id)
        .ok_or(TimelineError::ElementNotFound {
            id: element_a_id.into(),
        })?;
    let b_track = scene
        .element_anchor(element_b_id)
        .map(|b| b.track_id)
        .ok_or(TimelineError::ElementNotFound {
            id: element_b_id.into(),
        })?;
    if a_track != b_track {
        return Err(TimelineError::ElementTrackMismatch {
            element_id: element_b_id.into(),
            track_id: a_track.clone(),
            track_type: "video".into(),
        });
    }
    let Some(track) = scene.track_mut(&a_track) else {
        return Err(TimelineError::TrackNotFound { id: a_track });
    };
    let TimelineTrack::Video(video_track) = track else {
        return Err(TimelineError::ElementTrackMismatch {
            element_id: element_a_id.into(),
            track_id: a_track.clone(),
            track_type: "video".into(),
        });
    };
    let transitions = video_track.transitions.get_or_insert_with(Vec::new);
    match transitions
        .iter()
        .position(|t| t.element_a_id == element_a_id && t.element_b_id == element_b_id)
    {
        Some(index) => transitions[index] = transition,
        None => transitions.push(transition),
    }
    Ok(())
}

/// Remove the transition between two elements, if present.
pub fn remove_transition(
    scene: &mut TScene,
    element_a_id: &str,
    element_b_id: &str,
) -> Result<(), TimelineError> {
    let target = (element_a_id, element_b_id);
    for track in [scene.tracks.main.as_track_mut()]
        .into_iter()
        .chain(scene.tracks.overlay.iter_mut())
    {
        let TimelineTrack::Video(video_track) = track else {
            continue;
        };
        let Some(transitions) = video_track.transitions.as_mut() else {
            continue;
        };
        let before = transitions.len();
        transitions.retain(|t| (t.element_a_id.as_str(), t.element_b_id.as_str()) != target);
        if transitions.len() != before {
            return Ok(());
        }
    }
    Err(TimelineError::ElementNotFound {
        id: format!("transition {element_a_id}->{element_b_id}"),
    })
}

/// Add or replace a bookmark at `time`.
pub fn add_bookmark(scene: &mut TScene, bookmark: Bookmark) -> Result<(), TimelineError> {
    if scene.bookmarks.iter().any(|b| b.time == bookmark.time) {
        return Err(TimelineError::DuplicateElementId {
            id: format!("bookmark@{}", bookmark.time),
        });
    }
    scene.bookmarks.push(bookmark);
    Ok(())
}

/// Append a new overlay/audio track. The main video track is created by
/// [`TScene::empty`] / [`new_scene`] and cannot be appended.
pub fn add_track(scene: &mut TScene, track: TimelineTrack) -> Result<(), TimelineError> {
    if scene.track(track.id()).is_some() {
        return Err(TimelineError::DuplicateElementId {
            id: track.id().into(),
        });
    }
    match track {
        TimelineTrack::Audio(audio) => scene.tracks.audio.push(TimelineTrack::Audio(audio)),
        other => scene.tracks.overlay.push(other),
    }
    Ok(())
}

/// Remove an overlay/audio track by id; removing the main track is an error.
pub fn remove_track(scene: &mut TScene, track_id: &str) -> Result<(), TimelineError> {
    if scene.tracks.main.id() == track_id {
        return Err(TimelineError::ElementTrackMismatch {
            element_id: track_id.into(),
            track_id: track_id.into(),
            track_type: "main".into(),
        });
    }
    let before = scene.tracks.overlay.len() + scene.tracks.audio.len();
    scene.tracks.overlay.retain(|t| t.id() != track_id);
    scene.tracks.audio.retain(|t| t.id() != track_id);
    if scene.tracks.overlay.len() + scene.tracks.audio.len() == before {
        return Err(TimelineError::TrackNotFound {
            id: track_id.into(),
        });
    }
    Ok(())
}

/// Gap policy for [`ripple_delete`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RippleGapPolicy {
    /// Shift later elements on the same track back by the deleted
    /// element's span, closing the hole.
    Close,
    /// Remove the element only; later elements keep their positions.
    Leave,
}

/// Ripple delete (Task 3.5): remove `element_id` and, under
/// `Close`, pull every later element on the same track back by the
/// deleted element's visible duration (start-to-start ripple, the
/// NLE convention). Elements that started before the deleted span
/// are untouched. Pure function over `TScene`.
pub fn ripple_delete(
    scene: &mut TScene,
    element_id: &str,
    policy: RippleGapPolicy,
) -> Result<(), TimelineError> {
    let anchor = scene
        .element_anchor(element_id)
        .ok_or(TimelineError::ElementNotFound {
            id: element_id.into(),
        })?;
    let track_id = anchor.track_id.clone();
    let removed = remove_element(scene, element_id)?;
    if policy == RippleGapPolicy::Leave {
        return Ok(());
    }
    let span = removed.base().duration;
    let Some(track) = scene.track_mut(&track_id) else {
        return Err(TimelineError::TrackNotFound { id: track_id });
    };
    for element in track.elements_mut() {
        let base = element.base_mut();
        if base.start_time >= removed_start(&removed) {
            base.start_time -= span;
        }
    }
    Ok(())
}

fn removed_start(removed: &TimelineElement) -> i64 {
    removed.base().start_time
}

/// New scene factory: a main video track with stable ids; timestamps are
/// host clock values (`created_at` / `updated_at` ISO strings).
pub fn new_scene(
    scene_id: &str,
    name: &str,
    created_at: &str,
    main_track_id: &str,
    main_track_name: &str,
) -> TScene {
    TScene::empty(scene_id, name, created_at, main_track_id, main_track_name)
}
