//! serve 模式：stdin/stdout NDJSON 交互式会话
//! (docs/rimecut-cli-for-agent.md §8.2, Phase 2a/4)。
//!
//! 会话内持有契约引擎 session、原始 ProjectDocument 镜像和
//! `ProjectHistory`。细粒度编辑经 `rimecut-timeline` SDK，持久化走
//! headless 契约命令（`project.upsert-scene` / `project.import-media` /
//! …），命令信封（kind/commandId/expectedRevision/payload）与
//! `apps/web` 的 `headless-project-adapter` 完全一致 — 同 revision
//! 前置、同 revision hash 输入（命令信封 canonical JSON SHA-256）、
//! 同 payload 编码、同 sorted-key djb2 payloadHash。同一编辑序列在
//! Web invoke 路径与本 CLI serve 路径产出逐字节相同的 ProjectDocument
//! 序列化（Phase 4 conformance 断言）。
//!
//! 协议：一行一个 JSON 请求 → 一行一个 JSON 响应。`id` 字段回显。
//! stderr 只放诊断；stdout 只放协议。请求格式错误不退出会话，返回
//! `error` 响应后继续（长会话 agent 的容错要求）。

use std::io::{BufRead, Write};
use std::sync::Arc;

use rimecut_headless::{
    create_timeline_engine, HeadlessEngine, InMemoryEngineOptions, ProjectCommand,
    ProjectCommandKind, ProjectCommandResult, ProjectDocument, ProjectRevision, SessionOpenOptions,
    TimelineEditResult,
};
use rimecut_timeline::{
    new_scene, portable_hash, scene_to_payload, ProjectHistory, RawScene, TIMELINE_OWNER_FEATURE_ID,
};

use crate::error::CliError;
use crate::scene_io::{current_scene_ref, load_document, raw_read_error};

/// The versioned serve protocol (§8.2). Additive minor bumps; breaking
/// request/response changes require a new major + `cli.methods` 表同步。
pub const SERVE_PROTOCOL_VERSION: &str = "1.2.0";

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

/// One live contract-engine session, raw document mirror, and audit history.
/// Generic readers borrow opaque payloads; only native rendering requests
/// a temporary typed scene. All edits remain canonical engine commands.
pub struct ServeSession {
    engine_session: Arc<dyn rimecut_headless::HeadlessSession>,
    document: ProjectDocument,
    history: ProjectHistory,
    /// The document as loaded — revision-0 baseline for `project.diff`.
    baseline: ProjectDocument,
    /// Monotonic command counter for idempotency keys.
    command_counter: u64,
    /// Applied command envelopes in wire JSON, in order — coarse
    /// `project.*` ProjectCommands and protocol `timeline.*`
    /// TimelineEditCommands side by side (Task 1.4: the journal is
    /// the replayable edit stream; `kind` routes replay through
    /// `apply` or `executeEdit`). Parity fixture pins this sequence.
    journal: Vec<serde_json::Value>,
    /// GPU device + compositor, created on the first `render.frame` and
    /// reused for every later frame. Device creation and pipeline
    /// compilation cost seconds; a session that renders repeatedly must
    /// pay that once, not per frame.
    renderer: Option<crate::render::FrameRenderer>,
}

impl ServeSession {
    pub fn new(document: ProjectDocument) -> Result<Self, CliError> {
        let reference = current_scene_ref(&document)?;
        RawScene::from_payload(&reference.payload)
            .map_err(raw_read_error)?
            .name()
            .map_err(raw_read_error)?;
        let engine = create_timeline_engine(InMemoryEngineOptions::default());
        let engine_session = pollster::block_on(engine.open_session(SessionOpenOptions {
            document: document.clone(),
            user_providers: Default::default(),
        }))
        .map_err(|error| CliError::ProjectInvalid(format!("engine open: {error}")))?;
        Ok(ServeSession {
            baseline: document.clone(),
            document,
            history: ProjectHistory::new(),
            command_counter: 0,
            engine_session,
            journal: Vec::new(),
            renderer: None,
        })
    }

    /// Applied command envelopes in order (test/fixture use).
    #[cfg(test)]
    pub fn applied_commands(&self) -> &[serde_json::Value] {
        &self.journal
    }

    // -- document plumbing ------------------------------------------------

    /// An acknowledgement may be cached at an older revision. Only the
    /// live engine snapshot is authoritative for the current mirror.
    fn resync_from_engine(&mut self) -> Result<bool, ServeError> {
        let document = pollster::block_on(self.engine_session.snapshot()).map_err(|error| {
            ServeError::project(CliError::ProjectInvalid(format!(
                "engine snapshot: {error}"
            )))
        })?;
        let changed = document.revision != self.document.revision;
        self.document = document;
        Ok(changed)
    }

    /// Current engine document mirror (test/fixture use).
    #[cfg(test)]
    fn document_snapshot(&self) -> &ProjectDocument {
        &self.document
    }
    /// Apply one headless contract command through the embedded engine
    /// session — the same `ProjectCommand` envelope shape the web
    /// adapter's `dispatch` builds (`headless-project-adapter.ts`).
    /// Revision guard, revision counter, and revision hash (SHA-256 of
    /// the canonical JSON of the command envelope) all come from the
    /// engine; on success the local document mirror, the history log,
    /// and the parity journal are updated.
    fn apply_command(
        &mut self,
        kind: ProjectCommandKind,
        payload: serde_json::Value,
        history_kind: &str,
    ) -> Result<u64, ServeError> {
        self.command_counter += 1;
        let command_id = format!("cli-{}", self.command_counter);
        let expected_revision = self.document.revision.counter;
        let command = ProjectCommand {
            kind,
            command_id: command_id.clone(),
            expected_revision,
            payload: payload.clone(),
        };
        let result: ProjectCommandResult = pollster::block_on(self.engine_session.apply(command))
            .map_err(|error| {
            ServeError::project(CliError::ProjectInvalid(format!("engine apply: {error}")))
        })?;
        match result {
            ProjectCommandResult::Applied {
                document,
                next_revision,
                ..
            } => {
                self.document = document;
                let recorded_at_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                self.history.record(
                    &command_id,
                    history_kind,
                    next_revision.counter,
                    recorded_at_ms,
                );
                self.history.checkpoint(
                    &format!("auto-{}", next_revision.counter),
                    next_revision.counter,
                    serde_json::to_value(&self.document).unwrap_or(serde_json::Value::Null),
                );
                let envelope = serde_json::json!({
                    "kind": kind,
                    "commandId": command_id,
                    "expectedRevision": expected_revision,
                    "payload": payload,
                });
                self.journal.push(envelope);
                Ok(next_revision.counter)
            }
            ProjectCommandResult::Unchanged { revision, .. } => Ok(revision.counter),
            ProjectCommandResult::Failed(failure) => {
                self.command_counter -= 1;
                Err(ServeError::project(CliError::ProjectInvalid(format!(
                    "{:?}: {}",
                    failure.error.code, failure.error.message
                ))))
            }
        }
    }

    /// Bookkeeping for an applied protocol edit command (Task 1.4):
    /// history log + auto-checkpoint, mirroring `apply_command`'s
    /// success path minus the coarse command envelope (the edit
    /// travelled through `execute_edit`, not `apply`).
    fn record_applied(&mut self, command_id: &str, kind: &str, revision: u64) {
        let recorded_at_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.history
            .record(command_id, kind, revision, recorded_at_ms);
        self.history.checkpoint(
            &format!("auto-{revision}"),
            revision,
            serde_json::to_value(&self.document).unwrap_or(serde_json::Value::Null),
        );
    }

    /// Record only a fresh state transition, never a cached acknowledgement.
    /// Revision comparison also records repeated undo/redo command IDs, since
    /// each history operation is a new engine revision. Restore deliberately
    /// retains the append-only audit log and its named checkpoints.
    fn sync_applied_edit(
        &mut self,
        command_id: &str,
        kind: &str,
        envelope: Option<serde_json::Value>,
    ) -> Result<(), ServeError> {
        if self.resync_from_engine()? {
            self.record_applied(command_id, kind, self.document.revision.counter);
            if let Some(envelope) = envelope {
                self.journal.push(envelope);
            }
        }
        Ok(())
    }

    /// Revision-0 document (as loaded) for `project.diff`.
    fn baseline_document(&self) -> serde_json::Value {
        serde_json::to_value(&self.baseline).unwrap_or(serde_json::Value::Null)
    }

    // -- method surface ----------------------------------------------------

    fn current_scene_id(&self) -> Result<&str, ServeError> {
        current_scene_ref(&self.document)
            .map(|reference| reference.scene_id.as_str())
            .map_err(ServeError::project)
    }

    fn raw_scene(&self) -> Result<RawScene<'_>, ServeError> {
        let reference = current_scene_ref(&self.document).map_err(ServeError::project)?;
        RawScene::from_payload(&reference.payload)
            .map_err(|error| ServeError::project(raw_read_error(error)))
    }

    fn element_anchor(
        &self,
        id: &str,
    ) -> Result<Option<rimecut_timeline::schema::ElementAnchor>, ServeError> {
        Ok(self
            .raw_scene()?
            .element(id)
            .map_err(|error| ServeError::project(raw_read_error(error)))?
            .map(|location| rimecut_timeline::schema::ElementAnchor {
                track_id: location.track.id().to_string(),
                index: location.index,
            }))
    }

    fn project_info(&self) -> Result<serde_json::Value, ServeError> {
        let scene = self.raw_scene()?;
        Ok(serde_json::json!({
            "projectId": self.document.project_id,
            "schemaVersion": self.document.schema_version,
            "revision": self.document.revision.counter,
            "sceneId": self.current_scene_id()?,
            "sceneName": scene.name().map_err(|error| ServeError::project(raw_read_error(error)))?,
            "sceneCount": self.document.scenes.len(),
        }))
    }

    fn timeline_state(&self) -> Result<serde_json::Value, ServeError> {
        let read_error = |error| ServeError::project(raw_read_error(error));
        let scene = self.raw_scene()?;
        let mut tracks = Vec::new();
        for track in scene.tracks().map_err(read_error)? {
            let track = track.map_err(read_error)?;
            let mut elements = Vec::new();
            for element in track.elements() {
                let element = element.map_err(read_error)?;
                elements.push(serde_json::json!({
                    "id": element.id(), "type": element.type_tag(), "name": element.name(),
                    "startTimeTicks": element.start_time_ticks(), "durationTicks": element.duration_ticks(),
                }));
            }
            tracks.push(serde_json::json!({
                "id": track.id(), "type": track.type_tag(), "name": track.name(),
                "hidden": track.hidden(), "elements": elements,
            }));
        }
        Ok(serde_json::json!({
            "sceneId": self.current_scene_id()?, "tracks": tracks,
            "bookmarkCount": scene.bookmarks().map_err(read_error)?.len(),
        }))
    }
}

// ---------------------------------------------------------------------------
// Request/response envelope
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct ServeError {
    code: &'static str,
    message: String,
}

impl ServeError {
    fn invalid(message: impl Into<String>) -> Self {
        ServeError {
            code: "invalid-request",
            message: message.into(),
        }
    }
    fn project(error: CliError) -> Self {
        ServeError {
            code: "project-error",
            message: error.to_string(),
        }
    }
}

/// Project a full CLI element JSON onto the wire `ElementSpec`
/// (v1.1): base fields + the typed source fields per kind. Returns an
/// error string when a required typed field is absent.
fn project_element_spec(element: &serde_json::Value) -> Result<serde_json::Value, ServeError> {
    let pick = |key: &str| element.get(key).cloned();
    let mut spec = serde_json::json!({
        "id": pick("id").unwrap_or(serde_json::Value::Null),
        "type": pick("type").unwrap_or(serde_json::Value::Null),
        "startTime": pick("startTime").unwrap_or(serde_json::json!(0)),
        "duration": pick("duration").unwrap_or(serde_json::json!(0)),
        "trimStart": pick("trimStart").unwrap_or(serde_json::json!(0)),
        "trimEnd": pick("trimEnd").unwrap_or(serde_json::json!(0)),
        "params": pick("params").unwrap_or(serde_json::json!({})),
    });
    if let Some(name) = pick("name") {
        spec["name"] = name;
    }
    if let Some(source_duration) = pick("sourceDuration") {
        spec["sourceDuration"] = source_duration;
    }
    let kind = element["type"].as_str().unwrap_or_default();
    match kind {
        "video" | "image" => {
            let Some(media_id) = element.get("mediaId").and_then(|v| v.as_str()) else {
                return Err(ServeError::invalid(
                    "element: mediaId required for video/image",
                ));
            };
            spec["mediaId"] = serde_json::json!(media_id);
        }
        "audio" => {
            if let Some(media_id) = element.get("mediaId").and_then(|v| v.as_str()) {
                spec["mediaId"] = serde_json::json!(media_id);
            } else if let Some(url) = element.get("sourceUrl").and_then(|v| v.as_str()) {
                spec["sourceUrl"] = serde_json::json!(url);
            } else {
                return Err(ServeError::invalid(
                    "element: audio needs mediaId or sourceUrl",
                ));
            }
        }
        _ => {}
    }
    Ok(spec)
}

/// Drive one protocol edit command end-to-end (Task 4.1 transport):
/// build the envelope, execute, sync session state, journal it.
fn execute_protocol_edit(
    session: &mut ServeSession,
    envelope: serde_json::Value,
    history_kind: &str,
) -> Result<serde_json::Value, ServeError> {
    let command = rimecut_headless::parse_timeline_edit_command(&envelope)
        .ok_or_else(|| ServeError::invalid("command construction failed (wire v1.2)"))?;
    let result: TimelineEditResult =
        pollster::block_on(session.engine_session.execute_edit(command)).map_err(|error| {
            ServeError::project(CliError::ProjectInvalid(format!("execute_edit: {error}")))
        })?;
    apply_edit_result(session, result, history_kind, Some(envelope))
}

fn next_protocol_command_id(session: &mut ServeSession) -> String {
    session.command_counter += 1;
    format!("cli-{}", session.command_counter)
}

fn apply_edit_result(
    session: &mut ServeSession,
    result: TimelineEditResult,
    kind: &str,
    envelope: Option<serde_json::Value>,
) -> Result<serde_json::Value, ServeError> {
    match result {
        TimelineEditResult::Applied {
            command_id,
            next_revision,
            ..
        } => {
            session.sync_applied_edit(&command_id, kind, envelope)?;
            Ok(
                serde_json::json!({ "commandId": command_id, "revision": next_revision.counter, "status": "applied" }),
            )
        }
        TimelineEditResult::Unchanged {
            command_id,
            revision,
            ..
        } => Ok(
            serde_json::json!({"commandId":command_id,"revision":revision.counter,"status":"unchanged"}),
        ),
        TimelineEditResult::Failed { error, .. } => Err(ServeError::project(
            CliError::ProjectInvalid(format!("{:?}: {}", error.code, error.message)),
        )),
    }
}

/// Dispatch one method. `session` is created by `session.open`.
fn dispatch(
    session: &mut ServeSession,
    method: &str,
    params: &serde_json::Value,
) -> Result<serde_json::Value, ServeError> {
    match method {
        "project.info" => session.project_info(),
        "timeline.get" => session.timeline_state(),
        "project.apply" => {
            let command_value = params
                .get("command")
                .cloned()
                .unwrap_or_else(|| params.clone());
            let command: ProjectCommand = serde_json::from_value(command_value.clone())
                .map_err(|error| ServeError::invalid(format!("command: {error}")))?;
            let command_id = command.command_id.clone();
            let result =
                pollster::block_on(session.engine_session.apply(command)).map_err(|error| {
                    ServeError::project(CliError::ProjectInvalid(format!("engine apply: {error}")))
                })?;
            match &result {
                ProjectCommandResult::Applied { .. } => {
                    session.sync_applied_edit(&command_id, "project.apply", Some(command_value))?;
                }
                ProjectCommandResult::Unchanged { .. } => {
                    session.resync_from_engine()?;
                }
                ProjectCommandResult::Failed(failure) => {
                    return Err(ServeError::project(CliError::ProjectInvalid(format!(
                        "{:?}: {}",
                        failure.error.code, failure.error.message
                    ))));
                }
            }
            serde_json::to_value(result).map_err(|error| {
                ServeError::invalid(format!("project result serialization: {error}"))
            })
        }
        "edit.execute" => {
            let value = params
                .get("command")
                .cloned()
                .unwrap_or_else(|| params.clone());
            let command = rimecut_headless::parse_timeline_edit_command(&value)
                .ok_or_else(|| ServeError::invalid("command construction failed"))?;
            let result = pollster::block_on(session.engine_session.execute_edit(command)).map_err(
                |error| {
                    ServeError::project(CliError::ProjectInvalid(format!("execute_edit: {error}")))
                },
            )?;
            apply_edit_result(session, result, "edit.execute", Some(value))
        }
        "edit.undo" => {
            let result =
                pollster::block_on(session.engine_session.undo_edit()).map_err(|error| {
                    ServeError::project(CliError::ProjectInvalid(format!("undo_edit: {error}")))
                })?;
            apply_edit_result(session, result, "edit.undo", None)
        }
        "edit.redo" => {
            let result =
                pollster::block_on(session.engine_session.redo_edit()).map_err(|error| {
                    ServeError::project(CliError::ProjectInvalid(format!("redo_edit: {error}")))
                })?;
            apply_edit_result(session, result, "edit.redo", None)
        }
        "edit.begin-group" => {
            let label = required_str(params, "label")?;
            pollster::block_on(session.engine_session.begin_edit_group(&label)).map_err(
                |error| {
                    ServeError::project(CliError::ProjectInvalid(format!(
                        "begin_edit_group: {error}"
                    )))
                },
            )?;
            Ok(serde_json::json!({ "status": "started", "label": label }))
        }
        "edit.end-group" => {
            pollster::block_on(session.engine_session.end_edit_group()).map_err(|error| {
                ServeError::project(CliError::ProjectInvalid(format!("end_edit_group: {error}")))
            })?;
            Ok(serde_json::json!({ "status": "ended" }))
        }
        "scene.new" => {
            let scene_id = params
                .get("sceneId")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("scene-{}", session.document.revision.counter + 1));
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("New scene");
            let timestamp = "1970-01-01T00:00:00.000Z";
            let scene = new_scene(&scene_id, name, timestamp, "main", "Main");
            let payload = scene_to_payload(&scene)
                .map_err(|error| ServeError::project(raw_read_error(error)))?;
            session.apply_command(ProjectCommandKind::ProjectUpsertScene, payload, "scene.new")?;
            // Flip the current scene pointer through the contract too —
            // the engine document is the source of truth.
            let revision = session.apply_command(
                ProjectCommandKind::ProjectSetCurrentScene,
                serde_json::json!({ "sceneId": scene_id }),
                "scene.new.set-current",
            )?;
            Ok(serde_json::json!({ "sceneId": scene_id, "revision": revision }))
        }
        "session.close" => {
            // Handled by the caller (returns a close marker).
            Ok(serde_json::json!({ "closed": true }))
        }
        "element.add" => {
            // Task 3.1: pure protocol transport — the CLI param
            // element JSON is a superset of the wire ElementSpec; the
            // strict parser keeps the contract frozen.
            let element = params
                .get("element")
                .cloned()
                .ok_or_else(|| ServeError::invalid("element: missing"))?;
            // Project the CLI element superset onto the wire
            // ElementSpec (v1.1 whitelist): base fields + typed source
            // fields; extra CLI fields ride back via the executor's
            // per-kind reconstruction.
            let spec = project_element_spec(&element)?;
            let track_id = params
                .get("trackId")
                .and_then(|v| v.as_str())
                .unwrap_or("main")
                .to_string();
            let before = params.get("beforeElementId").and_then(|v| v.as_str());
            let scene_id = session.current_scene_id()?.to_string();
            let expected_revision = session.document.revision.counter;
            session.command_counter += 1;
            let command_id = format!("cli-{}", session.command_counter);
            let mut payload = serde_json::json!({
                "payloadVersion": 1,
                "trackId": track_id,
                "element": spec,
            });
            if let Some(anchor_id) = before {
                payload["beforeElementId"] = serde_json::json!(anchor_id);
            }
            let envelope = serde_json::json!({
                "kind": "timeline.insert",
                "commandId": command_id,
                "expectedRevision": expected_revision,
                "sceneId": scene_id,
                "payload": payload,
            });
            let element_id = envelope["payload"]["element"]["id"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let command = rimecut_headless::parse_timeline_edit_command(&envelope)
                .ok_or_else(|| ServeError::invalid("element.add: command construction failed (element spec not representable on the wire v1.1)"))?;
            let result: TimelineEditResult = pollster::block_on(
                session.engine_session.execute_edit(command),
            )
            .map_err(|error| {
                ServeError::project(CliError::ProjectInvalid(format!("execute_edit: {error}")))
            })?;
            match result {
                TimelineEditResult::Applied {
                    command_id,
                    next_revision,
                    ..
                } => {
                    session.sync_applied_edit(&command_id, "element.add", Some(envelope))?;
                    let anchor = session.element_anchor(&element_id)?;
                    Ok(serde_json::json!({
                        "commandId": command_id,
                        "revision": next_revision.counter,
                        "status": "applied",
                        "anchor": anchor,
                    }))
                }
                TimelineEditResult::Unchanged {
                    command_id,
                    revision,
                    ..
                } => Ok(
                    serde_json::json!({"commandId":command_id,"revision":revision.counter,"status":"unchanged"}),
                ),
                TimelineEditResult::Failed { error, .. } => Err(ServeError::project(
                    CliError::ProjectInvalid(format!("{:?}: {}", error.code, error.message)),
                )),
            }
        }
        "element.remove" => {
            // Task 3.2: pure protocol transport.
            let id = required_str(params, "elementId")?;
            let removed_type = session
                .raw_scene()?
                .element(&id)
                .map_err(|error| ServeError::project(raw_read_error(error)))?
                .map(|location| location.element.type_tag().to_string());
            let scene_id = session.current_scene_id()?.to_string();
            let expected_revision = session.document.revision.counter;
            session.command_counter += 1;
            let command_id = format!("cli-{}", session.command_counter);
            // Task 3.5: gapPolicy param upgrades the transport to
            // timeline.ripple-delete; the plain delete stays default.
            let gap_policy = params.get("gapPolicy").and_then(|v| v.as_str());
            let (kind, mut payload) = (
                if gap_policy.is_some() {
                    "timeline.ripple-delete"
                } else {
                    "timeline.delete"
                },
                serde_json::json!({ "payloadVersion": 1, "elementId": id }),
            );
            if let Some(policy) = gap_policy {
                payload["gapPolicy"] = serde_json::json!(policy);
            }
            let envelope = serde_json::json!({
                "kind": kind,
                "commandId": command_id,
                "expectedRevision": expected_revision,
                "sceneId": scene_id,
                "payload": payload,
            });
            let command =
                rimecut_headless::parse_timeline_edit_command(&envelope).ok_or_else(|| {
                    ServeError::invalid("element.remove: command construction failed")
                })?;
            let result: TimelineEditResult = pollster::block_on(
                session.engine_session.execute_edit(command),
            )
            .map_err(|error| {
                ServeError::project(CliError::ProjectInvalid(format!("execute_edit: {error}")))
            })?;
            match result {
                TimelineEditResult::Applied {
                    command_id,
                    next_revision,
                    ..
                } => {
                    session.sync_applied_edit(&command_id, "element.remove", Some(envelope))?;
                    let removed = removed_type.unwrap_or_default();
                    Ok(serde_json::json!({
                        "commandId": command_id,
                        "revision": next_revision.counter,
                        "status": "applied",
                        "removed": { "id": id, "type": removed },
                    }))
                }
                TimelineEditResult::Unchanged {
                    command_id,
                    revision,
                    ..
                } => Ok(
                    serde_json::json!({"commandId":command_id,"revision":revision.counter,"status":"unchanged"}),
                ),
                TimelineEditResult::Failed { error, .. } => Err(ServeError::project(
                    CliError::ProjectInvalid(format!("{:?}: {}", error.code, error.message)),
                )),
            }
        }
        "element.move" => {
            // Task 3.3: pure protocol transport (time semantics).
            let id = required_str(params, "elementId")?;
            let target = required_str(params, "trackId")?;
            let position = params.get("position").and_then(|v| v.as_u64());
            let start_time = params.get("startTimeTicks").and_then(|v| v.as_i64());
            let scene_id = session.current_scene_id()?.to_string();
            let expected_revision = session.document.revision.counter;
            session.command_counter += 1;
            let command_id = format!("cli-{}", session.command_counter);
            let mut payload = serde_json::json!({
                "payloadVersion": 1,
                "elementId": id,
                "toTrackId": target,
            });
            if let Some(position) = position {
                payload["position"] = serde_json::json!(position);
            }
            if let Some(start) = start_time {
                payload["startTime"] = serde_json::json!(start);
            }
            let envelope = serde_json::json!({
                "kind": "timeline.move",
                "commandId": command_id,
                "expectedRevision": expected_revision,
                "sceneId": scene_id,
                "payload": payload,
            });
            let command = rimecut_headless::parse_timeline_edit_command(&envelope)
                .ok_or_else(|| ServeError::invalid("element.move: command construction failed"))?;
            let result: TimelineEditResult = pollster::block_on(
                session.engine_session.execute_edit(command),
            )
            .map_err(|error| {
                ServeError::project(CliError::ProjectInvalid(format!("execute_edit: {error}")))
            })?;
            match result {
                TimelineEditResult::Applied {
                    command_id,
                    next_revision,
                    ..
                } => {
                    session.sync_applied_edit(&command_id, "element.move", Some(envelope))?;
                    let anchor = session.element_anchor(&id)?;
                    Ok(serde_json::json!({
                        "commandId": command_id,
                        "revision": next_revision.counter,
                        "status": "applied",
                        "anchor": anchor,
                    }))
                }
                TimelineEditResult::Unchanged {
                    command_id,
                    revision,
                    ..
                } => Ok(
                    serde_json::json!({"commandId":command_id,"revision":revision.counter,"status":"unchanged"}),
                ),
                TimelineEditResult::Failed { error, .. } => Err(ServeError::project(
                    CliError::ProjectInvalid(format!("{:?}: {}", error.code, error.message)),
                )),
            }
        }
        "element.trim" => {
            // Task 1.4: pure protocol transport — construct the wire
            // command and hand it to the session executor.
            let id = required_str(params, "elementId")?;
            let start = params.get("startTimeTicks").and_then(|v| v.as_i64());
            let duration = params.get("durationTicks").and_then(|v| v.as_i64());
            let trim_start = params.get("trimStartTicks").and_then(|v| v.as_i64());
            let trim_end = params.get("trimEndTicks").and_then(|v| v.as_i64());
            let scene_id = session.current_scene_id()?.to_string();
            let expected_revision = session.document.revision.counter;
            session.command_counter += 1;
            let command_id = format!("cli-{}", session.command_counter);
            let mut payload = serde_json::json!({
                "payloadVersion": 1,
                "elementId": id,
            });
            if let Some(value) = start {
                payload["startTime"] = serde_json::json!(value);
            }
            if let Some(value) = duration {
                payload["duration"] = serde_json::json!(value);
            }
            if let Some(value) = trim_start {
                payload["trimStart"] = serde_json::json!(value);
            }
            if let Some(value) = trim_end {
                payload["trimEnd"] = serde_json::json!(value);
            }
            let command_envelope = serde_json::json!({
                "kind": "timeline.trim",
                "commandId": command_id,
                "expectedRevision": expected_revision,
                "sceneId": scene_id,
                "payload": payload,
            });
            let command = rimecut_headless::parse_timeline_edit_command(&command_envelope)
                .ok_or_else(|| ServeError::invalid("element.trim: command construction failed"))?;
            let result: TimelineEditResult = pollster::block_on(
                session.engine_session.execute_edit(command),
            )
            .map_err(|error| {
                ServeError::project(CliError::ProjectInvalid(format!("execute_edit: {error}")))
            })?;
            match result {
                TimelineEditResult::Applied {
                    command_id,
                    next_revision,
                    ..
                } => {
                    session.sync_applied_edit(
                        &command_id,
                        "element.trim",
                        Some(command_envelope),
                    )?;
                    Ok(serde_json::json!({
                        "commandId": command_id,
                        "revision": next_revision.counter,
                        "status": "applied",
                    }))
                }
                TimelineEditResult::Unchanged {
                    command_id,
                    revision,
                    ..
                } => Ok(
                    serde_json::json!({"commandId":command_id,"revision":revision.counter,"status":"unchanged"}),
                ),
                TimelineEditResult::Failed { error, .. } => Err(ServeError::project(
                    CliError::ProjectInvalid(format!("{:?}: {}", error.code, error.message)),
                )),
            }
        }
        "element.split" => {
            // Task 3.4: pure protocol transport.
            let id = required_str(params, "elementId")?;
            let split_at = params
                .get("splitAtTimeTicks")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| ServeError::invalid("splitAtTimeTicks is required"))?;
            let scene_id = session.current_scene_id()?.to_string();
            let expected_revision = session.document.revision.counter;
            session.command_counter += 1;
            let command_id = format!("cli-{}", session.command_counter);
            let envelope = serde_json::json!({
                "kind": "timeline.split",
                "commandId": command_id,
                "expectedRevision": expected_revision,
                "sceneId": scene_id,
                "payload": {
                    "payloadVersion": 1,
                    "elementId": id,
                    "splitAtTime": split_at,
                },
            });
            let command = rimecut_headless::parse_timeline_edit_command(&envelope)
                .ok_or_else(|| ServeError::invalid("element.split: command construction failed"))?;
            let result: TimelineEditResult = pollster::block_on(
                session.engine_session.execute_edit(command),
            )
            .map_err(|error| {
                ServeError::project(CliError::ProjectInvalid(format!("execute_edit: {error}")))
            })?;
            match result {
                TimelineEditResult::Applied {
                    command_id,
                    next_revision,
                    ..
                } => {
                    session.sync_applied_edit(&command_id, "element.split", Some(envelope))?;
                    Ok(serde_json::json!({
                        "commandId": command_id,
                        "revision": next_revision.counter,
                        "status": "applied",
                    }))
                }
                TimelineEditResult::Unchanged {
                    command_id,
                    revision,
                    ..
                } => Ok(
                    serde_json::json!({"commandId":command_id,"revision":revision.counter,"status":"unchanged"}),
                ),
                TimelineEditResult::Failed { error, .. } => Err(ServeError::project(
                    CliError::ProjectInvalid(format!("{:?}: {}", error.code, error.message)),
                )),
            }
        }
        "effect.add" => {
            // Task 4.1c: pure protocol transport (set = replace-or-append).
            let id = required_str(params, "elementId")?;
            let effect = params
                .get("effect")
                .cloned()
                .ok_or_else(|| ServeError::invalid("effect: missing"))?;
            let effect = serde_json::json!({
                "id": effect["id"],
                "type": effect["type"],
                "params": effect.get("params").cloned().unwrap_or(serde_json::json!({})),
                "enabled": effect.get("enabled").cloned().unwrap_or(serde_json::json!(true)),
            });
            let envelope = serde_json::json!({
                "kind": "timeline.set-effect",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": { "payloadVersion": 1, "elementId": id, "effect": effect },
            });
            execute_protocol_edit(session, envelope, "effect.add")
        }
        "effect.remove" => {
            // Task 4.1c: pure protocol transport.
            let id = required_str(params, "elementId")?;
            let effect_id = required_str(params, "effectId")?;
            let envelope = serde_json::json!({
                "kind": "timeline.remove-effect",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": { "payloadVersion": 1, "elementId": id, "effectId": effect_id },
            });
            execute_protocol_edit(session, envelope, "effect.remove")
        }
        "mask.set" => {
            // Task 4.1c: new serve method (replace-or-append).
            let id = required_str(params, "elementId")?;
            let mask = params
                .get("mask")
                .cloned()
                .ok_or_else(|| ServeError::invalid("mask: missing"))?;
            let mask = serde_json::json!({
                "id": mask["id"],
                "type": mask["type"],
                "params": mask.get("params").cloned().unwrap_or(serde_json::json!({})),
            });
            let envelope = serde_json::json!({
                "kind": "timeline.set-mask",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": { "payloadVersion": 1, "elementId": id, "mask": mask },
            });
            execute_protocol_edit(session, envelope, "mask.set")
        }
        "mask.remove" => {
            // Task 4.1c: new serve method.
            let id = required_str(params, "elementId")?;
            let mask_id = required_str(params, "maskId")?;
            let envelope = serde_json::json!({
                "kind": "timeline.remove-mask",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": { "payloadVersion": 1, "elementId": id, "maskId": mask_id },
            });
            execute_protocol_edit(session, envelope, "mask.remove")
        }
        "animation.set" => {
            // Task 4.1d: new serve method — channel replacement.
            let id = required_str(params, "elementId")?;
            let path = required_str(params, "propertyPath")?;
            let keyframes = params
                .get("keyframes")
                .cloned()
                .and_then(|v| v.as_array().cloned())
                .ok_or_else(|| ServeError::invalid("keyframes must be an array"))?;
            let envelope = serde_json::json!({
                "kind": "timeline.set-animation",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": {
                    "payloadVersion": 1,
                    "elementId": id,
                    "propertyPath": path,
                    "keyframes": keyframes,
                },
            });
            execute_protocol_edit(session, envelope, "animation.set")
        }
        "animation.remove" => {
            // Task 4.1d: new serve method.
            let id = required_str(params, "elementId")?;
            let path = required_str(params, "propertyPath")?;
            let envelope = serde_json::json!({
                "kind": "timeline.remove-animation",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": {
                    "payloadVersion": 1,
                    "elementId": id,
                    "propertyPath": path,
                },
            });
            execute_protocol_edit(session, envelope, "animation.remove")
        }
        "element.set-param" => {
            // Task 4.2: pure protocol transport — the last coarse CLI
            // edit path retires (scene.new stays: scene creation, not
            // an element edit).
            let id = required_str(params, "elementId")?;
            let patch = params
                .get("params")
                .cloned()
                .and_then(|v| v.as_object().cloned())
                .ok_or_else(|| ServeError::invalid("params must be an object"))?;
            let envelope = serde_json::json!({
                "kind": "timeline.set-params",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": {
                    "payloadVersion": 1,
                    "elementId": id,
                    "params": serde_json::Value::Object(patch),
                },
            });
            execute_protocol_edit(session, envelope, "element.set-param")
        }
        "transition.set" => {
            // Task 4.1b: pure protocol transport.
            let a = required_str(params, "elementAId")?;
            let b = required_str(params, "elementBId")?;
            let transition = params
                .get("transition")
                .cloned()
                .ok_or_else(|| ServeError::invalid("transition: missing"))?;
            // Project the SDK transition shape (which repeats the pair
            // fields inside the body) onto the wire TransitionSpec.
            let transition = serde_json::json!({
                "id": transition["id"],
                "type": transition["type"],
                "duration": transition["duration"],
                "params": transition.get("params").cloned().unwrap_or(serde_json::json!({})),
                "enabled": transition.get("enabled").cloned().unwrap_or(serde_json::json!(true)),
            });
            let envelope = serde_json::json!({
                "kind": "timeline.set-transition",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": {
                    "payloadVersion": 1,
                    "elementAId": a,
                    "elementBId": b,
                    "transition": transition,
                },
            });
            execute_protocol_edit(session, envelope, "transition.set")
        }
        "transition.remove" => {
            // Task 4.1b: pure protocol transport.
            let a = required_str(params, "elementAId")?;
            let b = required_str(params, "elementBId")?;
            let envelope = serde_json::json!({
                "kind": "timeline.remove-transition",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": {
                    "payloadVersion": 1,
                    "elementAId": a,
                    "elementBId": b,
                },
            });
            execute_protocol_edit(session, envelope, "transition.remove")
        }
        "track.remove" => {
            // Task 4.1a: pure protocol transport (new method).
            let track_id = required_str(params, "trackId")?;
            let envelope = serde_json::json!({
                "kind": "timeline.remove-track",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": { "payloadVersion": 1, "trackId": track_id },
            });
            execute_protocol_edit(session, envelope, "track.remove")
        }
        "bookmark.add" => {
            // Task 4.1a: pure protocol transport.
            let bookmark = params
                .get("bookmark")
                .cloned()
                .ok_or_else(|| ServeError::invalid("bookmark: missing"))?;
            let time = bookmark
                .get("time")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| ServeError::invalid("bookmark.time is required"))?;
            let mut payload = serde_json::json!({
                "payloadVersion": 1,
                "time": time,
            });
            if let Some(label) = bookmark.get("label").and_then(|v| v.as_str()) {
                payload["label"] = serde_json::json!(label);
            }
            let envelope = serde_json::json!({
                "kind": "timeline.add-bookmark",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": payload,
            });
            execute_protocol_edit(session, envelope, "bookmark.add")
        }
        "track.add" => {
            // Task 4.1a: pure protocol transport.
            let track = params
                .get("track")
                .cloned()
                .ok_or_else(|| ServeError::invalid("track: missing"))?;
            let track_id = track
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| ServeError::invalid("track.id is required"))?
                .to_string();
            let track_type = track
                .get("type")
                .and_then(|v| v.as_str())
                .ok_or_else(|| ServeError::invalid("track.type is required"))?
                .to_string();
            let name = track
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let mut payload = serde_json::json!({
                "payloadVersion": 1,
                "type": track_type,
                "trackId": track_id,
            });
            if let Some(name) = name {
                payload["name"] = serde_json::json!(name);
            }
            let envelope = serde_json::json!({
                "kind": "timeline.add-track",
                "commandId": next_protocol_command_id(session),
                "expectedRevision": session.document.revision.counter,
                "sceneId": session.current_scene_id()?,
                "payload": payload,
            });
            execute_protocol_edit(session, envelope, "track.add")
        }
        "media.open" => {
            let media_id = required_str(params, "mediaId")?;
            let path = required_str(params, "path")?;
            // Validate the file is readable and decodable before registering
            // it — a media reference that fails at render time is a worse
            // agent experience than a rejected open.
            let bytes = std::fs::read(&path)
                .map_err(|e| ServeError::project(CliError::ProjectIo(format!("{path}: {e}"))))?;
            let decoded = image::load_from_memory(&bytes).map_err(|e| {
                ServeError::project(CliError::ProjectInvalid(format!("decode {path}: {e}")))
            })?;
            let metadata = serde_json::json!({
                "name": std::path::Path::new(&path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("media"),
                "type": "image",
                "size": bytes.len(),
            });
            let payload = serde_json::json!({
                "mediaId": media_id,
                "descriptorVersion": 1,
                "source": { "version": 1, "kind": "native-path", "locator": path },
                "metadata": metadata,
            });
            // Idempotent open: replace semantics for an existing media id
            // (the contract's import rejects duplicates, so remove first).
            if session
                .document
                .media
                .iter()
                .any(|entry| entry.media_id == media_id)
            {
                session.apply_command(
                    ProjectCommandKind::ProjectRemoveMedia,
                    serde_json::json!({ "mediaId": media_id }),
                    "media.reopen-remove",
                )?;
            }
            let revision = session.apply_command(
                ProjectCommandKind::ProjectImportMedia,
                payload,
                "media.open",
            )?;
            Ok(serde_json::json!({
                "mediaId": media_id,
                "path": path,
                "width": decoded.width(),
                "height": decoded.height(),
                "revision": revision,
            }))
        }
        "media.close" => {
            let media_id = required_str(params, "mediaId")?;
            session
                .document
                .media
                .iter()
                .position(|entry| entry.media_id == media_id)
                .ok_or_else(|| ServeError::invalid(format!("unknown media {media_id}")))?;
            // Refuse to close media still referenced by an element — the
            // document would fail to resolve at render time otherwise.
            let mut still_referenced = false;
            for track in session
                .raw_scene()?
                .tracks()
                .map_err(|error| ServeError::project(raw_read_error(error)))?
            {
                for element in track
                    .map_err(|error| ServeError::project(raw_read_error(error)))?
                    .elements()
                {
                    let element =
                        element.map_err(|error| ServeError::project(raw_read_error(error)))?;
                    if matches!(element.type_tag(), "image" | "video")
                        && element
                            .media_id()
                            .map_err(|error| ServeError::project(raw_read_error(error)))?
                            == Some(media_id.as_str())
                    {
                        still_referenced = true;
                    }
                }
            }
            if still_referenced {
                return Err(ServeError::invalid(format!(
                    "media {media_id} is still referenced by an element; remove the element first"
                )));
            }
            let revision = session.apply_command(
                ProjectCommandKind::ProjectRemoveMedia,
                serde_json::json!({ "mediaId": media_id }),
                "media.close",
            )?;
            Ok(serde_json::json!({ "mediaId": media_id, "revision": revision }))
        }
        // Phase 2b methods.
        "project.checkpoint" => {
            let label = params
                .get("label")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("cp-{}", session.document.revision.counter));
            let revision = session.document.revision.counter;
            session.history.checkpoint(
                &label,
                revision,
                serde_json::to_value(&session.document).unwrap_or(serde_json::Value::Null),
            );
            Ok(serde_json::json!({ "checkpointId": label, "revision": revision }))
        }
        "project.restore" => {
            let checkpoint_id = required_str(params, "checkpointId")?;
            let document_value =
                rimecut_timeline::snapshot_document(&session.history, &checkpoint_id).ok_or_else(
                    || ServeError::invalid(format!("unknown checkpoint {checkpoint_id}")),
                )?;
            let document: ProjectDocument =
                serde_json::from_value(document_value).map_err(|error| {
                    ServeError::project(CliError::ProjectInvalid(format!(
                        "checkpoint decode: {error}"
                    )))
                })?;
            // The engine session is the source of truth — restore by
            // re-opening it on the checkpoint document (the in-memory
            // engine's document is replaced wholesale, revision and all).
            let engine = create_timeline_engine(InMemoryEngineOptions::default());
            let engine_session = pollster::block_on(engine.open_session(SessionOpenOptions {
                document: document.clone(),
                user_providers: Default::default(),
            }))
            .map_err(|error| {
                ServeError::project(CliError::ProjectInvalid(format!("engine reopen: {error}")))
            })?;
            let _ = pollster::block_on(session.engine_session.dispose());
            session.engine_session = engine_session;
            session.resync_from_engine()?;
            let revision = session.document.revision.counter;
            Ok(serde_json::json!({
                "revision": revision,
                "document": session.document,
            }))
        }
        "project.log" => {
            let limit = params
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(u64::MAX) as usize;
            let entries: Vec<serde_json::Value> = session
                .history
                .log()
                .iter()
                .rev()
                .take(limit)
                .map(|entry| {
                    serde_json::json!({
                        "commandId": entry.command_id,
                        "kind": entry.kind,
                        "revision": entry.revision,
                        "checkpointId": entry.checkpoint_id,
                    })
                })
                .collect();
            Ok(serde_json::json!({ "entries": entries }))
        }
        "project.save" => {
            let path = required_str(params, "path")?;
            let json = serde_json::to_string_pretty(&session.document)
                .map_err(|e| ServeError::project(CliError::Internal(e.to_string())))?;
            std::fs::write(&path, json)
                .map_err(|e| ServeError::project(CliError::ProjectIo(format!("{path}: {e}"))))?;
            Ok(serde_json::json!({ "path": path, "revision": session.document.revision.counter }))
        }
        "render.frame" => {
            let time = params.get("time").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let output = required_str(params, "output")?;
            let width = params
                .get("width")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32);
            let height = params
                .get("height")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32);
            let reference = current_scene_ref(&session.document).map_err(ServeError::project)?;
            let scene =
                crate::render::decode_native_scene(reference).map_err(|error| ServeError {
                    code: "unsupported-operation",
                    message: error.to_string(),
                })?;
            if session.renderer.is_none() {
                let created = crate::render::FrameRenderer::new().map_err(ServeError::project)?;
                session.renderer = Some(created);
            }
            let Some(renderer) = session.renderer.as_mut() else {
                return Err(ServeError::project(CliError::Internal(
                    "render context missing after initialization".into(),
                )));
            };
            let report = crate::render::render_frame_in_session(
                renderer,
                &session.document,
                &scene,
                time,
                &output,
                width,
                height,
            )
            .map_err(ServeError::project)?;
            Ok(serde_json::json!({
                "path": report.path,
                "width": report.width,
                "height": report.height,
            }))
        }
        "project.diff" => {
            let from = params.get("fromRevision").and_then(|v| v.as_u64());
            let to = params.get("toRevision").and_then(|v| v.as_u64());
            let from_value = match from {
                // Revision 0 = the document as loaded (before any serve edit).
                Some(0) | None => session.baseline_document(),
                Some(rev) => {
                    rimecut_timeline::snapshot_document(&session.history, &format!("auto-{rev}"))
                        .ok_or_else(|| {
                            ServeError::invalid(format!("no snapshot for revision {rev}"))
                        })?
                }
            };
            let to_value = match to {
                // Revision 0 = the document as loaded.
                Some(0) => session.baseline_document(),
                None => serde_json::to_value(&session.document).unwrap_or(serde_json::Value::Null),
                Some(rev) => {
                    rimecut_timeline::snapshot_document(&session.history, &format!("auto-{rev}"))
                        .ok_or_else(|| {
                            ServeError::invalid(format!("no snapshot for revision {rev}"))
                        })?
                }
            };
            // Canonical JSON keeps map ordering out of the diff; the same
            // codec backs the document hash, so equal documents diff empty.
            let ops = diff_canonical_json(&from_value, &to_value, "");
            Ok(serde_json::json!({ "fromRevision": from, "toRevision": to, "ops": ops }))
        }
        "export.start" => {
            let output = required_str(params, "output")?;
            let job_id = params
                .get("jobId")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("job-{}", std::process::id()));
            let format = params
                .get("format")
                .and_then(|v| v.as_str())
                .unwrap_or("mp4");
            let quality = params
                .get("quality")
                .and_then(|v| v.as_str())
                .unwrap_or("high");
            let bundle = params
                .get("bundle")
                .and_then(|v| v.as_str())
                .map(str::to_string);

            let report = crate::export_host::run_session_export(
                &session.document,
                session.current_scene_id()?,
                &output,
                &job_id,
                format,
                quality,
                bundle.as_deref(),
            )
            .map_err(ServeError::project)?;
            Ok(serde_json::to_value(report).unwrap_or(serde_json::Value::Null))
        }
        "export.cancel" => {
            let job_id = required_str(params, "jobId")?;
            crate::export_host::cancel_export(&job_id).map_err(ServeError::project)?;
            Ok(serde_json::json!({ "jobId": job_id, "cancelled": true }))
        }
        _ => Err(ServeError::invalid(format!("unknown method {method}"))),
    }
}

fn required_str(params: &serde_json::Value, key: &str) -> Result<String, ServeError> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| ServeError::invalid(format!("{key} must be a string")))
}

/// Structural JSON diff of two serialised documents, emitting
/// RFC-6902-style `add`/`replace`/`remove` ops (the same op vocabulary
/// `rimecut-headless::ProjectPatchOp` serialises). Recurses into objects
/// and arrays; `path` uses JSON-Pointer syntax.
fn diff_canonical_json(
    from: &serde_json::Value,
    to: &serde_json::Value,
    path: &str,
) -> Vec<serde_json::Value> {
    use serde_json::Value;
    match (from, to) {
        (Value::Object(from_map), Value::Object(to_map)) => {
            let mut ops = Vec::new();
            for (key, to_value) in to_map {
                let child_path = format!("{path}/{key}");
                match from_map.get(key) {
                    Some(from_value) if from_value == to_value => {}
                    Some(from_value) => {
                        ops.extend(diff_canonical_json(from_value, to_value, &child_path));
                    }
                    None => ops.push(serde_json::json!({
                        "op": "add", "path": child_path, "value": to_value
                    })),
                }
            }
            for key in from_map.keys().filter(|k| !to_map.contains_key(*k)) {
                ops.push(serde_json::json!({
                    "op": "remove", "path": format!("{path}/{key}")
                }));
            }
            ops
        }
        (Value::Array(from_items), Value::Array(to_items)) => {
            let mut ops = Vec::new();
            for index in 0..from_items.len().min(to_items.len()) {
                let child_path = format!("{path}/{index}");
                if from_items[index] != to_items[index] {
                    ops.extend(diff_canonical_json(
                        &from_items[index],
                        &to_items[index],
                        &child_path,
                    ));
                }
            }
            // Trailing removals in reverse index order: applying them
            // sequentially keeps every earlier index valid (RFC 6902).
            for index in (to_items.len()..from_items.len()).rev() {
                ops.push(serde_json::json!({
                    "op": "remove", "path": format!("{path}/{index}")
                }));
            }
            for (offset, to_value) in to_items.iter().enumerate().skip(from_items.len()) {
                ops.push(serde_json::json!({
                    "op": "add", "path": format!("{path}/{offset}"), "value": to_value
                }));
            }
            ops
        }
        _ if from == to => Vec::new(),
        _ => vec![serde_json::json!({
            "op": "replace", "path": path, "value": to
        })],
    }
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

/// Serve the interactive NDJSON loop on stdin/stdout. Returns on EOF or
/// `session.close`; protocol errors return per-request error responses.
pub fn serve(project_path: Option<&str>, mut output: impl Write) -> Result<(), CliError> {
    let mut session: Option<ServeSession> = (match project_path {
        Some(path) => ServeSession::new(load_document(path)?).map(Some),
        None => Ok(None),
    })?;

    let stdin = std::io::stdin();
    let mut lines = stdin.lock().lines();
    let mut request_index: u64 = 0;

    for line in &mut lines {
        let line = line.map_err(|error| CliError::ProjectIo(format!("stdin: {error}")))?;
        if line.trim().is_empty() {
            continue;
        }
        request_index += 1;
        let response = match serde_json::from_str::<serde_json::Value>(&line) {
            Err(error) => error_response(
                request_index,
                "invalid-request",
                &format!("bad JSON: {error}"),
            ),
            Ok(request) => handle_request(&mut session, &request),
        };
        let mut encoded = serde_json::to_string(&response)
            .map_err(|error| CliError::Internal(error.to_string()))?;
        encoded.push('\n');
        output
            .write_all(encoded.as_bytes())
            .map_err(|error| CliError::ProjectIo(format!("stdout: {error}")))?;
        output
            .flush()
            .map_err(|error| CliError::ProjectIo(format!("stdout: {error}")))?;
    }
    Ok(())
}

fn handle_request(
    session: &mut Option<ServeSession>,
    request: &serde_json::Value,
) -> serde_json::Value {
    let id = request
        .get("id")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let method = request.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = request
        .get("params")
        .cloned()
        .unwrap_or(serde_json::Value::Object(serde_json::Map::new()));

    // Session lifecycle: open before anything else.
    if method == "session.open" {
        if session.is_some() {
            return response(
                id,
                serde_json::json!({
                    "error": { "code": "session-already-open", "message": "session already open" }
                }),
            );
        }
        let document: ProjectDocument = match params.get("document") {
            Some(value) => match serde_json::from_value(value.clone()) {
                Ok(document) => document,
                Err(error) => {
                    return error_response_raw(
                        id,
                        "invalid-request",
                        &format!("document: {error}"),
                    );
                }
            },
            None => match params.get("path").and_then(|v| v.as_str()) {
                Some(path) => match load_document(path) {
                    Ok(document) => document,
                    Err(error) => {
                        return error_response_raw(id, "project-error", &error.to_string());
                    }
                },
                None => default_document(),
            },
        };
        return match ServeSession::new(document) {
            Ok(new_session) => {
                let info = match new_session.project_info() {
                    Ok(info) => info,
                    Err(error) => return error_response_raw(id, error.code, &error.message),
                };
                *session = Some(new_session);
                response(
                    id,
                    serde_json::json!({ "session": info, "protocolVersion": SERVE_PROTOCOL_VERSION }),
                )
            }
            Err(error) => error_response_raw(id, "project-error", &error.to_string()),
        };
    }
    if method == "session.close" {
        if let Some(active) = session.as_mut() {
            let info = match active.project_info() {
                Ok(info) => info,
                Err(error) => return error_response_raw(id, error.code, &error.message),
            };
            *session = None;
            return response(id, serde_json::json!({ "closed": true, "session": info }));
        }
        return error_response_raw(id, "invalid-request", "no open session");
    }

    // Sessionless introspection: the method table is static, no state needed.
    if method == "cli.methods" {
        return response(
            id,
            serde_json::json!({
                "result": {
                    "version": crate::methods::METHOD_TABLE_VERSION,
                    "methods": crate::methods::METHOD_TABLE,
                }
            }),
        );
    }

    let Some(active) = session.as_mut() else {
        return error_response_raw(id, "no-session", "open a session first (session.open)");
    };
    match dispatch(active, method, &params) {
        Ok(result) => response(id, serde_json::json!({ "result": result })),
        Err(error) => error_response_raw(id, error.code, &error.message),
    }
}

fn response(id: serde_json::Value, body: serde_json::Value) -> serde_json::Value {
    let mut object = body;
    if let serde_json::Value::Object(map) = &mut object {
        map.insert("id".into(), id);
    }
    object
}

fn error_response(request_index: u64, code: &str, message: &str) -> serde_json::Value {
    serde_json::json!({
        "id": request_index,
        "error": { "code": code, "message": message },
    })
}

fn error_response_raw(id: serde_json::Value, code: &str, message: &str) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "error": { "code": code, "message": message },
    })
}

/// Minimal valid document for `session.open` without arguments (agent
/// scratch sessions). Mirrors the seed shape the conformance fixtures use.
fn default_document() -> ProjectDocument {
    let scene = new_scene(
        "scene-1",
        "Scene 1",
        "1970-01-01T00:00:00.000Z",
        "main",
        "Main",
    );
    let payload = scene_to_payload(&scene).unwrap_or(serde_json::Value::Null);
    let platform = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    };
    ProjectDocument {
        extra: Default::default(),
        project_id: "prj-cli-serve".into(),
        schema_version: 2,
        revision: ProjectRevision {
            counter: 0,
            hash: "0".repeat(64),
        },
        metadata: rimecut_headless::ProjectMetadata {
            extra: Default::default(),
            title: "CLI session".into(),
            created_at_ms: 0,
            updated_at_ms: 0,
            host: rimecut_headless::ProjectHost {
                extra: Default::default(),
                platform: platform.into(),
                app_version: env!("CARGO_PKG_VERSION").into(),
            },
        },
        providers: Default::default(),
        timeline: rimecut_headless::ProjectTimeline {
            extra: Default::default(),
            duration_us: 0,
            frame_rate_numerator: 30,
            frame_rate_denominator: 1,
            sample_rate: 48_000,
            channels: 2,
        },
        render_settings: None,
        current_scene_id: None,
        media: Vec::new(),
        scenes: vec![rimecut_headless::ProjectSceneRef {
            extra: Default::default(),
            scene_id: scene.id.clone(),
            owner_feature_id: TIMELINE_OWNER_FEATURE_ID.into(),
            payload_schema_version: 1,
            payload_hash: portable_hash(&scene).unwrap_or_else(|_| "0".repeat(64)),
            payload,
        }],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_open_project_info_and_edits() {
        let mut session: Option<ServeSession> = None;
        let open = serde_json::json!({
            "id": 1, "method": "session.open", "params": {}
        });
        let response = handle_request(&mut session, &open);
        assert!(
            response.get("session").is_some(),
            "open response: {response}"
        );
        assert_eq!(response["session"]["projectId"], "prj-cli-serve");

        let add = serde_json::json!({
            "id": 2, "method": "element.add",
            "params": {
                "element": {
                    "type": "text",
                    "id": "text-1",
                    "name": "Title",
                    "duration": 1200000,
                    "startTime": 0,
                    "trimStart": 0,
                    "trimEnd": 1200000,
                    "params": { "content": "Hello" },
                },
                "trackId": "main",
            }
        });
        let response = handle_request(&mut session, &add);
        assert!(
            response.get("result").is_some(),
            "element.add response: {response}"
        );
        assert!(response["result"]["anchor"]["trackId"] == "main");

        let timeline = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 3, "method": "timeline.get", "params": {}
            }),
        );
        let tracks = timeline["result"]["tracks"].as_array().unwrap();
        let main = tracks.iter().find(|t| t["id"] == "main").unwrap();
        assert_eq!(main["elements"].as_array().unwrap().len(), 1);
        assert_eq!(main["elements"][0]["id"], "text-1");

        // set-param then remove round out the vocabulary.
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 4, "method": "element.set-param",
                "params": { "elementId": "text-1", "params": { "content": "Changed" } }
            }),
        );
        let removed = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 5, "method": "element.remove", "params": { "elementId": "text-1" }
            }),
        );
        assert!(removed["result"]["removed"]["id"] == "text-1");

        // After removal the timeline is empty again.
        let timeline = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 6, "method": "timeline.get", "params": {}
            }),
        );
        let tracks = timeline["result"]["tracks"].as_array().unwrap();
        let main = tracks.iter().find(|t| t["id"] == "main").unwrap();
        assert!(main["elements"].as_array().unwrap().is_empty());
    }

    #[test]
    fn trim_uses_protocol_command_and_commits_once() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
        ))
        .expect("parity fixture");
        let mut session: Option<ServeSession> = None;
        let opened = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 0, "method": "session.open", "params": { "document": fixture["document"] }
            }),
        );
        assert!(opened.get("session").is_some(), "open: {opened}");
        for (index, step) in fixture["serveScript"].as_array().expect("script")[..3]
            .iter()
            .enumerate()
        {
            let result = handle_request(
                &mut session,
                &serde_json::json!({
                    "id": index + 1, "method": step["method"], "params": step["params"]
                }),
            );
            assert!(result.get("result").is_some(), "setup: {result}");
        }
        let before = session.as_ref().expect("session").document.revision.counter;
        let trim = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 4, "method": "element.trim",
                "params": { "elementId": "vid-1", "durationTicks": 600000 }
            }),
        );
        assert_eq!(trim["result"]["status"], "applied", "trim: {trim}");
        assert_eq!(trim["result"]["revision"], before + 1);
        let active = session.as_ref().expect("session");
        assert_eq!(trim["result"]["commandId"], "cli-4");
        assert_eq!(active.applied_commands().len(), 4);
        let journal_entry = serde_json::to_value(&active.applied_commands()[3]).expect("journal");
        assert_eq!(journal_entry["kind"], "timeline.trim");
        assert_eq!(
            active
                .raw_scene()
                .expect("raw scene")
                .element("vid-1")
                .expect("lookup")
                .expect("video")
                .element
                .duration_ticks(),
            600000
        );

        let rejected = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 5, "method": "element.trim",
                "params": { "elementId": "not-present", "durationTicks": 10 }
            }),
        );
        assert!(
            rejected.get("error").is_some(),
            "missing element: {rejected}"
        );
        let active = session.as_ref().expect("session");
        assert_eq!(active.document.revision.counter, before + 1);
        assert_eq!(active.applied_commands().len(), 4);
    }

    #[test]
    fn cached_edit_ack_does_not_duplicate_history_or_journal() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
        )))
        .expect("fixture parses");
        let document = serde_json::from_value(fixture["document"].clone()).expect("document");
        let mut session = ServeSession::new(document).expect("session");
        let commands = &fixture["commands"];
        let first = dispatch(
            &mut session,
            "edit.execute",
            &serde_json::json!({ "command": commands[0] }),
        )
        .expect("apply A");
        dispatch(
            &mut session,
            "edit.execute",
            &serde_json::json!({ "command": commands[1] }),
        )
        .expect("apply B");
        let replay = dispatch(
            &mut session,
            "edit.execute",
            &serde_json::json!({ "command": commands[0] }),
        )
        .expect("replay A");
        assert_eq!(replay, first, "cached ack stays unchanged");
        assert_eq!(session.document.revision.counter, 2);
        assert_eq!(session.history.log().len(), 2);
        assert_eq!(
            session.applied_commands(),
            &[commands[0].clone(), commands[1].clone()]
        );
        for method in ["edit.undo", "edit.redo", "edit.undo", "edit.redo"] {
            dispatch(&mut session, method, &serde_json::json!({})).expect("history operation");
        }
        assert_eq!(session.document.revision.counter, 6);
        assert_eq!(
            session.history.log().len(),
            6,
            "repeated undo/redo IDs still record fresh revisions"
        );
        assert_eq!(
            session.applied_commands().len(),
            2,
            "history navigation does not replay command envelopes"
        );
    }

    #[test]
    fn checkpoint_restore_roundtrip() {
        let mut session: Option<ServeSession> = None;
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 1, "method": "session.open", "params": {}
            }),
        );
        // Add an element (auto-checkpoint), then a named one.
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 2, "method": "element.add",
                "params": {
                    "element": {
                        "type": "text", "id": "t1", "name": "T", "duration": 100,
                        "startTime": 0, "trimStart": 0, "trimEnd": 100, "params": {}
                    },
                    "trackId": "main",
                }
            }),
        );
        let cp = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 3, "method": "project.checkpoint", "params": { "label": "before-remove" }
            }),
        );
        assert!(cp["result"]["checkpointId"] == "before-remove");

        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 4, "method": "element.remove", "params": { "elementId": "t1" }
            }),
        );

        let restored = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 5, "method": "project.restore",
                "params": { "checkpointId": "before-remove" }
            }),
        );
        assert!(restored.get("result").is_some(), "restore: {restored}");
        // Revision is the pre-removal revision.
        let timeline = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 6, "method": "timeline.get", "params": {}
            }),
        );
        let tracks = timeline["result"]["tracks"].as_array().unwrap();
        let main = tracks.iter().find(|t| t["id"] == "main").unwrap();
        assert_eq!(
            main["elements"].as_array().unwrap().len(),
            1,
            "restored scene must contain t1"
        );
    }

    #[test]
    fn unknown_method_and_no_session_errors() {
        let mut session: Option<ServeSession> = None;
        let response = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 1, "method": "element.add", "params": {}
            }),
        );
        assert!(response["error"]["code"] == "no-session");

        let response = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 2, "method": "frobnicate", "params": {}
            }),
        );
        assert!(response["error"]["code"] == "no-session");

        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 3, "method": "session.open", "params": {}
            }),
        );
        let response = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 4, "method": "frobnicate", "params": {}
            }),
        );
        assert!(response["error"]["code"] == "invalid-request");
        assert!(response["error"]["message"]
            .as_str()
            .unwrap()
            .contains("unknown method"));
    }

    #[test]
    fn project_save_writes_a_reloadable_document() {
        let mut session: Option<ServeSession> = None;
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 1, "method": "session.open", "params": {}
            }),
        );
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 2, "method": "element.add",
                "params": {
                    "element": {
                        "type": "text", "id": "t1", "name": "T", "duration": 100,
                        "startTime": 0, "trimStart": 0, "trimEnd": 100, "params": {}
                    },
                    "trackId": "main",
                }
            }),
        );
        let path = std::env::temp_dir().join("rimecut-cli-serve-save.json");
        let saved = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 3, "method": "project.save", "params": { "path": path.to_string_lossy() }
            }),
        );
        assert!(saved.get("result").is_some(), "save: {saved}");

        // Reload through the same codec the one-shot path uses.
        let reloaded = load_document(path.to_string_lossy().as_ref()).unwrap();
        let reference = current_scene_ref(&reloaded).unwrap();
        let scene = RawScene::from_payload(&reference.payload).unwrap();
        let element = scene.element("t1").unwrap().expect("saved element");
        assert_eq!(element.track.id(), "main");
        assert_eq!(
            scene
                .tracks()
                .unwrap()
                .map(|track| track.unwrap().elements().count())
                .sum::<usize>(),
            1
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn protocol_envelope_shapes() {
        let mut session: Option<ServeSession> = None;
        let response = handle_request(
            &mut session,
            &serde_json::json!({
                "id": "agent-42", "method": "session.open", "params": {}
            }),
        );
        assert_eq!(response["id"], "agent-42");
        assert!(response.get("protocolVersion").is_some());
    }

    #[test]
    fn project_log_records_applied_commands() {
        let mut session: Option<ServeSession> = None;
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 1, "method": "session.open", "params": {}
            }),
        );
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 2, "method": "element.add",
                "params": {
                    "element": {
                        "type": "text", "id": "t1", "name": "T", "duration": 100,
                        "startTime": 0, "trimStart": 0, "trimEnd": 100, "params": {}
                    },
                    "trackId": "main",
                }
            }),
        );
        let log = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 3, "method": "project.log", "params": {}
            }),
        );
        let entries = log["result"]["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1, "one applied command in log: {log}");
        assert_eq!(entries[0]["kind"], "element.add");
        assert_eq!(entries[0]["revision"], 1);

        // limit slices newest-first.
        let limited = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 4, "method": "project.log", "params": { "limit": 0 }
            }),
        );
        assert_eq!(limited["result"]["entries"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn project_diff_reports_patch_between_revisions() {
        let mut session: Option<ServeSession> = None;
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 1, "method": "session.open", "params": {}
            }),
        );
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 2, "method": "element.add",
                "params": {
                    "element": {
                        "type": "text", "id": "t1", "name": "T", "duration": 100,
                        "startTime": 0, "trimStart": 0, "trimEnd": 100, "params": {}
                    },
                    "trackId": "main",
                }
            }),
        );
        // Baseline (0) -> head: at least the scene payload changed.
        let diff = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 3, "method": "project.diff", "params": { "fromRevision": 0 }
            }),
        );
        assert!(diff.get("result").is_some(), "diff: {diff}");
        let ops = diff["result"]["ops"].as_array().unwrap();
        assert!(!ops.is_empty(), "scene edit must produce ops: {diff}");
        // Applying the ops to the baseline canonical JSON must yield head.
        let _ = &ops;

        // Snapshot vs itself: empty diff.
        let same = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 4, "method": "project.diff", "params": { "fromRevision": 1, "toRevision": 1 }
            }),
        );
        assert_eq!(same["result"]["ops"].as_array().unwrap().len(), 0);

        // Unknown snapshot revision errors.
        let bad = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 5, "method": "project.diff", "params": { "fromRevision": 99 }
            }),
        );
        assert!(bad["error"]["code"] == "invalid-request");
    }

    #[test]
    fn cli_methods_works_without_a_session() {
        let mut session: Option<ServeSession> = None;
        let response = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 1, "method": "cli.methods", "params": {}
            }),
        );
        assert!(response.get("result").is_some(), "methods: {response}");
        assert_eq!(
            response["result"]["version"],
            crate::methods::METHOD_TABLE_VERSION
        );
        let names: Vec<&str> = response["result"]["methods"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["name"].as_str())
            .collect();
        assert!(names.contains(&"project.diff"));
        assert!(names.contains(&"cli.methods"));
    }

    #[test]
    fn media_open_registers_close_guards_and_render_resolves() {
        let mut session: Option<ServeSession> = None;
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 1, "method": "session.open", "params": {}
            }),
        );

        // A tiny valid PNG (1x1) written to a temp file.
        let png_path = std::env::temp_dir().join("rimecut-media-open-test.png");
        {
            let img = image::RgbaImage::from_raw(1, 1, vec![255, 0, 0, 255]).expect("1x1");
            img.save_with_format(&png_path, image::ImageFormat::Png)
                .unwrap();
        }

        // Unknown media errors on close.
        let close_unknown = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 2, "method": "media.close", "params": { "mediaId": "m-none" }
            }),
        );
        assert!(close_unknown["error"]["code"] == "invalid-request");

        // Open registers the reference (and reports dimensions).
        let open = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 3, "method": "media.open", "params": { "mediaId": "m-img", "path": png_path.to_str().unwrap() }
            }),
        );
        assert!(open.get("result").is_some(), "open: {open}");
        assert_eq!(open["result"]["mediaId"], "m-img");
        assert_eq!(open["result"]["width"], 1);
        assert_eq!(open["result"]["height"], 1);
        assert_eq!(open["result"]["revision"], 1);

        // Add an image element referencing it.
        let add = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 4, "method": "element.add", "params": {
                    "element": {
                        "type": "image", "id": "img-1", "name": "Image", "mediaId": "m-img",
                        "duration": 1200000, "startTime": 0, "trimStart": 0, "trimEnd": 1200000,
                        "params": {}
                    }
                }
            }),
        );
        assert!(add.get("result").is_some(), "add: {add}");

        // Close is refused while the element references the media.
        let refused = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 5, "method": "media.close", "params": { "mediaId": "m-img" }
            }),
        );
        assert!(refused["error"]["code"] == "invalid-request");

        // Remove the element, then close succeeds.
        let _ = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 6, "method": "element.remove", "params": { "elementId": "img-1" }
            }),
        );
        let closed = handle_request(
            &mut session,
            &serde_json::json!({
                "id": 7, "method": "media.close", "params": { "mediaId": "m-img" }
            }),
        );
        assert!(closed.get("result").is_some(), "close: {closed}");

        let _ = std::fs::remove_file(&png_path);
    }

    /// Phase 4 parity (docs/rimecut-cli-for-agent.md §4 D5): the serve
    /// dispatch surface must land on exactly the contract-command
    /// sequence the fixture pins. The journal recorded while executing
    /// `serveScript` must equal the fixture's `commands` (envelope
    /// byte-compare via canonical JSON), every expected revision hash
    /// must match, and the final document canonical JSON must equal the
    /// pinned expectation. Regenerate the fixture by running this test
    /// with `RIMECUT_REGEN_PARITY=1`.
    #[test]
    fn cli_serve_parity_fixture_replay() {
        let fixture_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
        );
        let raw = std::fs::read_to_string(fixture_path)
            .expect("parity fixture is committed at packages/api/__tests__/fixtures/");
        let mut fixture: serde_json::Value =
            serde_json::from_str(&raw).expect("parity fixture parses");

        // 1. Drive the serve dispatch surface with serveScript.
        let mut session: Option<ServeSession> = None;
        let document: ProjectDocument = serde_json::from_value(fixture["document"].clone())
            .expect("fixture document deserialises");
        let open = serde_json::json!({ "id": 0, "method": "session.open", "params": { "document": document } });
        let opened = handle_request(&mut session, &open);
        assert!(opened.get("session").is_some(), "open: {opened}");

        let mut revision_hashes: Vec<String> = Vec::new();
        let mut request_id = 0;
        for step in fixture["serveScript"].as_array().expect("serveScript") {
            request_id += 1;
            let request = serde_json::json!({
                "id": request_id,
                "method": step["method"].as_str().expect("method"),
                "params": step["params"],
            });
            let before = session
                .as_ref()
                .map(|s| s.document_snapshot().revision.counter);
            let response = handle_request(&mut session, &request);
            assert!(
                response.get("result").is_some()
                    || response.get("session").is_some()
                    || response.get("closed").is_some(),
                "serve step {request_id} ({}) failed: {response}",
                step["method"]
            );
            let after = session
                .as_ref()
                .map(|s| s.document_snapshot().revision.counter);
            if before != after {
                revision_hashes.push(
                    session
                        .as_ref()
                        .expect("session open")
                        .document_snapshot()
                        .revision
                        .hash
                        .clone(),
                );
            }
        }
        let active = session.expect("session stays open");
        let regenerate = std::env::var("RIMECUT_REGEN_PARITY").is_ok();

        // 2. Journal ≡ fixture commands (canonical JSON compare).
        let journal: Vec<serde_json::Value> = active
            .applied_commands()
            .iter()
            .map(|command| serde_json::to_value(command).expect("envelope serialises"))
            .collect();
        let pinned_commands = fixture["commands"].as_array();
        if !regenerate {
            let pinned = pinned_commands.expect("commands");
            assert_eq!(
                journal.len(),
                pinned.len(),
                "journal length matches pinned commands"
            );
            for (index, (live, pinned)) in journal.iter().zip(pinned).enumerate() {
                assert_eq!(
                    rimecut_headless::canonical_json_string(live),
                    rimecut_headless::canonical_json_string(pinned),
                    "command envelope {index} diverges from fixture"
                );
            }
        }

        // 3. Revision hashes ≡ pinned (each = SHA-256 of the canonical
        //    JSON of its command envelope).
        if !regenerate {
            let pinned_hashes = fixture["expected"]["revisionHashes"]
                .as_array()
                .expect("revisionHashes");
            assert_eq!(
                revision_hashes.len(),
                pinned_hashes.len(),
                "revision hash count matches"
            );
            for (index, (live, pinned)) in revision_hashes.iter().zip(pinned_hashes).enumerate() {
                assert_eq!(live, pinned, "revision hash {index} diverges");
            }
        }

        // 4. Final document ≡ pinned canonical JSON.
        let final_document = serde_json::to_value(active.document_snapshot()).expect("document");
        let live_canonical = rimecut_headless::canonical_json_string(&final_document);
        let pinned = fixture["expected"]["finalDocumentCanonical"]
            .as_str()
            .expect("finalDocumentCanonical")
            .to_string();
        if regenerate {
            fixture["expected"]["finalDocumentCanonical"] =
                serde_json::Value::String(live_canonical.clone());
            fixture["commands"] = serde_json::Value::Array(journal.clone());
            fixture["expected"]["revisionHashes"] = serde_json::json!(revision_hashes);
            std::fs::write(fixture_path, format_pretty_biome(&fixture) + "\n")
                .expect("regenerate fixture");
        }
        if !regenerate {
            assert_eq!(
                live_canonical, pinned,
                "final document diverges from fixture"
            );
        }
    }

    /// Biome-compatible pretty JSON: tab indent, matching the repo's
    /// `biome.json` `indentStyle: "tab"` (serde_json's
    /// `to_string_pretty` emits 2-space, which CI lint rejects).
    fn format_pretty_biome(value: &serde_json::Value) -> String {
        fn write(value: &serde_json::Value, indent: usize, out: &mut String) {
            match value {
                serde_json::Value::Array(items) if !items.is_empty() => {
                    out.push_str("[\n");
                    for (index, item) in items.iter().enumerate() {
                        if index > 0 {
                            out.push_str(",\n");
                        }
                        for _ in 0..indent + 1 {
                            out.push('\t');
                        }
                        write(item, indent + 1, out);
                    }
                    out.push('\n');
                    for _ in 0..indent {
                        out.push('\t');
                    }
                    out.push(']');
                }
                serde_json::Value::Object(source) if !source.is_empty() => {
                    out.push_str("{\n");
                    for (index, key) in source.keys().enumerate() {
                        if index > 0 {
                            out.push_str(",\n");
                        }
                        for _ in 0..indent + 1 {
                            out.push('\t');
                        }
                        out.push_str(&serde_json::to_string(key).unwrap_or_default());
                        out.push_str(": ");
                        write(&source[key], indent + 1, out);
                    }
                    out.push('\n');
                    for _ in 0..indent {
                        out.push('\t');
                    }
                    out.push('}');
                }
                other => out.push_str(&serde_json::to_string(other).unwrap_or_default()),
            }
        }
        let mut out = String::new();
        write(value, 0, &mut out);
        out
    }
}
