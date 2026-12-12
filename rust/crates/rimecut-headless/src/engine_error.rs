//! Closed error union mirroring `EngineErrorCode` in
//! `@rimecut/api/headless/engine-error.ts`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EngineErrorCode {
    SessionInvalid,
    SessionDisposed,
    SessionBusy,
    SessionCancelled,
    ProjectSchemaOutdated,
    ProjectSchemaInvalid,
    ProjectRevisionStale,
    ProjectCommandRejected,
    EditCommandUnsupported,
    ProviderNotFound,
    ProviderUnavailable,
    ProviderInitFailed,
    ProviderRuntimeError,
    ProviderDisposed,
    MediaSourceUnreadable,
    MediaSourceFormatUnsupported,
    MediaSourcePermissionDenied,
    RenderCancelled,
    RenderTimedOut,
    RenderFailed,
    ExportCancelled,
    ExportFailed,
    HostUnsupported,
    HostMessageInvalid,
    HostTransportError,
}

/// JSON-shaped detail attached to every `EngineError`. Values MUST
/// be JSON-serialisable; binary payloads are encoded as Base64
/// strings so IPC round-trips stay lossless.
pub type EngineErrorDetail = BTreeMap<String, serde_json::Value>;

#[derive(Debug, Clone, thiserror::Error, Serialize, Deserialize)]
#[error("{code:?}: {message}")]
pub struct EngineError {
    pub code: EngineErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub detail: EngineErrorDetail,
}

impl EngineError {
    pub fn new(code: EngineErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: BTreeMap::new(),
        }
    }

    pub fn with_detail(mut self, key: &str, value: impl Into<serde_json::Value>) -> Self {
        self.detail.insert(key.to_string(), value.into());
        self
    }
}
