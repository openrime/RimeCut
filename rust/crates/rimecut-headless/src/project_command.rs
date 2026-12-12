//! Command envelope + RFC-6902-subset patch model.

use crate::engine_error::EngineError;
use crate::project_document::{ProjectDocument, ProjectRevision};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectCommandKind {
    #[serde(rename = "project.open")]
    ProjectOpen,
    #[serde(rename = "project.close")]
    ProjectClose,
    #[serde(rename = "project.import-media")]
    ProjectImportMedia,
    #[serde(rename = "project.remove-media")]
    ProjectRemoveMedia,
    #[serde(rename = "project.set-provider")]
    ProjectSetProvider,
    #[serde(rename = "project.set-providers")]
    ProjectSetProviders,
    #[serde(rename = "project.clear-provider")]
    ProjectClearProvider,
    #[serde(rename = "project.upsert-scene")]
    ProjectUpsertScene,
    #[serde(rename = "project.commit-timeline")]
    ProjectCommitTimeline,
    #[serde(rename = "project.remove-scene")]
    ProjectRemoveScene,
    #[serde(rename = "project.reorder-scenes")]
    ProjectReorderScenes,
    #[serde(rename = "project.set-current-scene")]
    ProjectSetCurrentScene,
    #[serde(rename = "project.update-metadata")]
    ProjectUpdateMetadata,
    #[serde(rename = "project.update-settings")]
    ProjectUpdateSettings,
    #[serde(rename = "project.migrate-schema")]
    ProjectMigrateSchema,
    #[serde(rename = "project.transaction")]
    ProjectTransaction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectCommand {
    pub kind: ProjectCommandKind,
    #[serde(rename = "commandId")]
    pub command_id: String,
    #[serde(rename = "expectedRevision")]
    pub expected_revision: u64,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum ProjectPatchOp {
    Add {
        path: String,
        value: serde_json::Value,
    },
    Replace {
        path: String,
        value: serde_json::Value,
    },
    Remove {
        path: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProjectPatch {
    pub ops: Vec<ProjectPatchOp>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum ProjectCommandResult {
    Applied {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "nextRevision")]
        next_revision: ProjectRevision,
        patch: ProjectPatch,
        document: ProjectDocument,
        #[serde(rename = "undoToken", skip_serializing_if = "Option::is_none", default)]
        undo_token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        history: Option<crate::edit_history::SessionHistoryState>,
    },
    #[serde(rename = "unchanged")]
    Unchanged {
        #[serde(rename = "commandId")]
        command_id: String,
        revision: ProjectRevision,
        document: ProjectDocument,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        history: Option<crate::edit_history::SessionHistoryState>,
    },
    Failed(ProjectCommandFailure),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectCommandFailure {
    #[serde(rename = "commandId")]
    pub command_id: String,
    pub error: EngineError,
}
