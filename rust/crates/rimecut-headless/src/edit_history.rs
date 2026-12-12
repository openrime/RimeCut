//! Session edit history: bounded undo/redo over applied edit
//! commands — Rust twin of `packages/api/src/headless/edit-history.ts`
//! (Task 2.1 of the timeline edit command protocol plan).
//!
//! Entries carry the undoToken plus before/after scene payloads;
//! undo/redo re-apply the opposite payload through the normal commit
//! path (a new revision each time — monotonic, no time travel).
//! Gesture coalescing: consecutive entries sharing a `merge_key`
//! collapse into one entry whose before-state is the gesture's first.
//! Groups: `begin_edit_group` collects until `end_edit_group` and
//! undoes as one unit. Pure data structure — the session owns when
//! to push.

use crate::{EngineError, EngineErrorCode};

use crate::project_transaction::DocumentDelta;

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryState {
    pub undo_depth: usize,
    pub redo_depth: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redo_token: Option<String>,
}

/// One undoable unit of applied edit history.
#[derive(Debug, Clone)]
pub struct EditHistoryEntry {
    pub undo_token: String,
    pub command_ids: Vec<String>,
    pub scene_id: String,
    /// Scene payload before the entry's first edit.
    pub before: serde_json::Value,
    /// Scene payload after the entry's last edit.
    pub after: serde_json::Value,
    /// Complete stored payloads for template-related scenes before the entry.
    pub related_before: Option<std::collections::BTreeMap<String, serde_json::Value>>,
    /// Complete stored payloads for template-related scenes after the entry.
    pub related_after: Option<std::collections::BTreeMap<String, serde_json::Value>>,
    /// Only touched project settings, with null representing absent render settings.
    pub before_settings: Option<serde_json::Value>,
    pub after_settings: Option<serde_json::Value>,
    pub merge_key: Option<String>,
    pub group_label: Option<String>,
}

/// History data remains scoped to its actual business domain.
#[derive(Debug, Clone)]
pub struct DocumentHistoryEntry {
    pub undo_token: String,
    pub command_ids: Vec<String>,
    pub delta: DocumentDelta,
}

#[derive(Debug, Clone)]
pub enum HistoryEntry {
    Scene(EditHistoryEntry),
    Document(DocumentHistoryEntry),
}

impl HistoryEntry {
    pub fn undo_token(&self) -> &str {
        match self {
            Self::Scene(entry) => &entry.undo_token,
            Self::Document(entry) => &entry.undo_token,
        }
    }
}

/// Bounded undo/redo stacks with gesture merge and group support.
pub struct EditHistory {
    undo_stack: Vec<HistoryEntry>,
    redo_stack: Vec<HistoryEntry>,
    limit: usize,
    open_group: Option<(String, Option<String>, Option<String>)>,
}

/// Default undo depth (matches the TS twin and the UI's prior limit).
pub const EDIT_HISTORY_LIMIT: usize = 200;

impl Default for EditHistory {
    fn default() -> Self {
        EditHistory::new(EDIT_HISTORY_LIMIT)
    }
}

impl EditHistory {
    pub fn new(limit: usize) -> Self {
        EditHistory {
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            limit,
            open_group: None,
        }
    }

    /// Validate the scene before executing an edit; groups are single-scene
    /// history units, not cross-scene transactions.
    pub fn validate_scene(&self, scene_id: &str) -> Result<(), EngineError> {
        if let Some((_, Some(anchor), _)) = &self.open_group {
            if anchor != scene_id {
                return Err(EngineError::new(
                    EngineErrorCode::ProjectCommandRejected,
                    "an edit group cannot span scenes",
                )
                .with_detail("sceneId", scene_id.to_string()));
            }
        }
        Ok(())
    }

    /// Record a successful edit, merging only within the same scene and
    /// gesture boundary. Rejection leaves both stacks untouched.
    pub fn push(&mut self, entry: EditHistoryEntry) -> Result<(), EngineError> {
        validate_settings_shape(&entry.before_settings, "history before settings")?;
        validate_settings_shape(&entry.after_settings, "history after settings")?;
        if let Some(HistoryEntry::Scene(top)) = self.undo_stack.last() {
            validate_settings_shape(&top.before_settings, "stored history before settings")?;
            validate_settings_shape(&top.after_settings, "stored history after settings")?;
        }
        self.validate_scene(&entry.scene_id)?;
        self.push_scene_entry(entry)
    }

    fn push_scene_entry(&mut self, mut entry: EditHistoryEntry) -> Result<(), EngineError> {
        if let Some((label, scene_id, first_command_id)) = &mut self.open_group {
            if scene_id.is_some() {
                if let Some(HistoryEntry::Scene(top)) = self.undo_stack.last_mut() {
                    merge_settings(top, entry.before_settings, entry.after_settings)?;
                    self.redo_stack.clear();
                    merge_related_scenes(top, entry.related_before, entry.related_after);
                    top.after = entry.after;
                    top.command_ids.extend(entry.command_ids);
                }
                return Ok(());
            }
            *scene_id = Some(entry.scene_id.clone());
            *first_command_id = entry.command_ids.first().cloned();
            entry.group_label = Some(label.clone());
            entry.merge_key = None;
        } else if let Some(HistoryEntry::Scene(top)) = self.undo_stack.last_mut() {
            if entry.merge_key.is_some()
                && entry.merge_key == top.merge_key
                && entry.scene_id == top.scene_id
                && top.group_label.is_none()
            {
                merge_settings(top, entry.before_settings, entry.after_settings)?;
                self.redo_stack.clear();
                merge_related_scenes(top, entry.related_before, entry.related_after);
                top.after = entry.after;
                top.command_ids.extend(entry.command_ids);
                return Ok(());
            }
        }
        self.redo_stack.clear();
        self.undo_stack.push(HistoryEntry::Scene(entry));
        self.trim_undo();
        Ok(())
    }

    pub fn push_document(&mut self, entry: DocumentHistoryEntry) -> Result<(), EngineError> {
        if self.open_group.is_some() {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "document transactions cannot be recorded inside a scene edit group",
            ));
        }
        self.redo_stack.clear();
        self.undo_stack.push(HistoryEntry::Document(entry));
        self.trim_undo();
        Ok(())
    }

    fn trim_undo(&mut self) {
        if self.undo_stack.len() > self.limit {
            self.undo_stack.remove(0);
        }
    }

    pub fn validate_document(&self) -> Result<(), EngineError> {
        if self.open_group.is_some() {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "document transactions cannot execute inside a scene edit group",
            ));
        }
        Ok(())
    }

    pub(crate) fn clear_redo(&mut self) {
        self.redo_stack.clear();
    }
    /// Terminate gesture coalescing without changing the historical payload.
    pub fn terminate_merge(&mut self) {
        if let Some(HistoryEntry::Scene(entry)) = self.undo_stack.last_mut() {
            entry.merge_key = None;
        }
    }

    pub fn peek_undo(&self) -> Option<&HistoryEntry> {
        self.undo_stack.last()
    }
    pub fn peek_redo(&self) -> Option<&HistoryEntry> {
        self.redo_stack.last()
    }

    pub fn pop_undo(&mut self) -> Option<HistoryEntry> {
        let entry = self.undo_stack.pop()?;
        self.open_group = None;
        self.redo_stack.push(entry.clone());
        Some(entry)
    }

    pub fn pop_redo(&mut self) -> Option<HistoryEntry> {
        let entry = self.redo_stack.pop()?;
        self.open_group = None;
        self.undo_stack.push(entry.clone());
        Some(entry)
    }

    pub fn begin_edit_group(&mut self, label: &str) -> Result<(), EngineError> {
        if self.open_group.is_some() {
            return Err(EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "nested edit groups are not supported",
            ));
        }
        self.open_group = Some((label.to_string(), None, None));
        Ok(())
    }
    pub fn end_edit_group(&mut self) {
        self.open_group = None;
    }

    pub fn invalidate_missing_scenes<'a, I>(&mut self, scene_ids: I)
    where
        I: IntoIterator<Item = &'a str>,
    {
        let scene_ids: std::collections::HashSet<&str> = scene_ids.into_iter().collect();
        self.undo_stack.retain(|entry| match entry {
            HistoryEntry::Document(_) => true,
            HistoryEntry::Scene(entry) => scene_entry_survives(entry, &scene_ids),
        });
        self.redo_stack.retain(|entry| match entry {
            HistoryEntry::Document(_) => true,
            HistoryEntry::Scene(entry) => scene_entry_survives(entry, &scene_ids),
        });
        let active_group_entry_missing =
            self.open_group
                .as_ref()
                .is_some_and(|(_, scene_id, first_command_id)| {
                    scene_id
                        .as_deref()
                        .is_some_and(|id| !scene_ids.contains(id))
                        || first_command_id.as_ref().is_some_and(|id| {
                            !self.undo_stack.iter().any(|entry| match entry {
                                HistoryEntry::Scene(entry) => entry.command_ids.first() == Some(id),
                                HistoryEntry::Document(_) => false,
                            })
                        })
                });
        if active_group_entry_missing {
            self.open_group = None;
        }
    }

    pub fn describe(&self) -> (usize, usize, Option<&str>) {
        (
            self.undo_stack.len(),
            self.redo_stack.len(),
            self.open_group.as_ref().map(|(label, _, _)| label.as_str()),
        )
    }

    pub fn tokens(&self) -> (Option<String>, Option<String>) {
        (
            self.undo_stack
                .last()
                .map(|entry| entry.undo_token().to_string()),
            self.redo_stack
                .last()
                .map(|entry| entry.undo_token().to_string()),
        )
    }

    pub fn history_state(&self) -> SessionHistoryState {
        let (undo_token, redo_token) = self.tokens();
        SessionHistoryState {
            undo_depth: self.undo_stack.len(),
            redo_depth: self.redo_stack.len(),
            undo_token,
            redo_token,
        }
    }
}

fn scene_entry_survives(
    entry: &EditHistoryEntry,
    scene_ids: &std::collections::HashSet<&str>,
) -> bool {
    scene_ids.contains(entry.scene_id.as_str())
        && entry
            .related_before
            .as_ref()
            .map_or(true, |r| r.keys().all(|id| scene_ids.contains(id.as_str())))
        && entry
            .related_after
            .as_ref()
            .map_or(true, |r| r.keys().all(|id| scene_ids.contains(id.as_str())))
}

fn merge_related_scenes(
    top: &mut EditHistoryEntry,
    before: Option<std::collections::BTreeMap<String, serde_json::Value>>,
    after: Option<std::collections::BTreeMap<String, serde_json::Value>>,
) {
    if let Some(incoming) = before {
        let existing = top
            .related_before
            .get_or_insert_with(std::collections::BTreeMap::new);
        for (scene_id, payload) in incoming {
            existing.entry(scene_id).or_insert(payload);
        }
    }
    if let Some(incoming) = after {
        top.related_after
            .get_or_insert_with(std::collections::BTreeMap::new)
            .extend(incoming);
    }
}

fn validate_settings_shape(
    settings: &Option<serde_json::Value>,
    label: &str,
) -> Result<(), EngineError> {
    if settings.as_ref().is_some_and(|value| !value.is_object()) {
        return Err(EngineError::new(
            EngineErrorCode::ProjectCommandRejected,
            format!("{label} must be an object"),
        ));
    }
    Ok(())
}

fn merge_settings(
    top: &mut EditHistoryEntry,
    before: Option<serde_json::Value>,
    after: Option<serde_json::Value>,
) -> Result<(), EngineError> {
    validate_settings_shape(&top.before_settings, "stored history before settings")?;
    validate_settings_shape(&top.after_settings, "stored history after settings")?;
    validate_settings_shape(&before, "history before settings")?;
    validate_settings_shape(&after, "history after settings")?;

    let mut merged_before = top.before_settings.clone();
    if let Some(value) = before {
        let incoming = value.as_object().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "history before settings must be an object",
            )
        })?;
        let existing = merged_before.get_or_insert_with(|| serde_json::json!({}));
        let existing = existing.as_object_mut().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "stored history before settings must be an object",
            )
        })?;
        for (key, value) in incoming {
            existing.entry(key.clone()).or_insert_with(|| value.clone());
        }
    }
    let mut merged_after = top.after_settings.clone();
    if let Some(value) = after {
        let incoming = value.as_object().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "history after settings must be an object",
            )
        })?;
        let existing = merged_after.get_or_insert_with(|| serde_json::json!({}));
        let existing = existing.as_object_mut().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProjectCommandRejected,
                "stored history after settings must be an object",
            )
        })?;
        existing.extend(incoming.clone());
    }
    top.before_settings = merged_before;
    top.after_settings = merged_after;
    Ok(())
}
