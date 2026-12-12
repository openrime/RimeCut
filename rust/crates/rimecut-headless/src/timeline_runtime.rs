//! Portable production composition shared by native and WASM consumers.

use crate::{
    BoxedEditFuture, EditExecution, InMemoryEngineOptions, InMemoryHeadlessEngine,
    TimelineEditCommand, TimelineEditExecutor,
};

/// Executes typed commands with the public timeline SDK on an isolated draft.
#[derive(Debug, Clone, Copy, Default)]
pub struct TimelineSdkExecutor;

impl TimelineEditExecutor for TimelineSdkExecutor {
    fn execute<'a>(
        &'a self,
        document: &'a serde_json::Value,
        command: &'a TimelineEditCommand,
    ) -> BoxedEditFuture<'a> {
        Box::pin(async move {
            let command = match serde_json::to_value(command) {
                Ok(command) => command,
                Err(error) => {
                    return EditExecution::Rejected {
                        reason: "payload-invalid".into(),
                        detail: error.to_string(),
                    }
                }
            };
            let (scene_id, scene_payload, project_settings) =
                match rimecut_timeline::execute_edit_on_document(document, &command) {
                    rimecut_timeline::EditExecOutcome::Applied {
                        scene_id,
                        scene_payload,
                    } => (scene_id, scene_payload, None),
                    rimecut_timeline::EditExecOutcome::AppliedWithSettings {
                        scene_id,
                        scene_payload,
                        project_settings,
                    } => (scene_id, scene_payload, Some(project_settings)),
                    rimecut_timeline::EditExecOutcome::Rejected(rejection) => {
                        return EditExecution::Rejected {
                            reason: rejection.reason,
                            detail: rejection.detail,
                        }
                    }
                };
            let related_scenes = match rimecut_timeline::synchronize_template_scene_snapshots(
                document,
                &scene_id,
                &scene_payload,
            ) {
                Ok(related_scenes) => related_scenes,
                Err(detail) => {
                    return EditExecution::Rejected {
                        reason: "payload-invalid".into(),
                        detail,
                    }
                }
            };
            let project_settings = match rimecut_timeline::finalize_semantic_edit_settings(
                document,
                &command,
                &scene_id,
                &scene_payload,
                &related_scenes,
                project_settings.as_ref(),
            ) {
                Ok(settings) => settings,
                Err(detail) => {
                    return EditExecution::Rejected {
                        reason: "payload-invalid".into(),
                        detail,
                    }
                }
            };
            if related_scenes.is_empty() {
                match project_settings {
                    Some(project_settings) => EditExecution::AppliedWithSettings {
                        scene_id,
                        scene_payload,
                        project_settings,
                    },
                    None => EditExecution::Applied {
                        scene_id,
                        scene_payload,
                    },
                }
            } else {
                EditExecution::AppliedWithDocumentChanges {
                    scene_id,
                    scene_payload,
                    related_scenes,
                    project_settings,
                }
            }
        })
    }
}

/// Create an engine with production timeline editing enabled. Session/provider
/// factories and capabilities are retained; `edit_executor` is replaced with
/// [`TimelineSdkExecutor`]. Use [`InMemoryHeadlessEngine::new`] for a custom executor.
pub fn create_timeline_engine(mut options: InMemoryEngineOptions) -> InMemoryHeadlessEngine {
    options.edit_executor = Some(std::sync::Arc::new(TimelineSdkExecutor));
    InMemoryHeadlessEngine::new(options)
}
