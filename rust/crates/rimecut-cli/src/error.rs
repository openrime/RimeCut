//! Error surface + stable exit-code mapping
//! (docs/rimecut-cli-for-agent.md §8.1: non-zero exit = `EngineError`
//! closed set mapping, frozen with the Phase 0 vocabulary).

use rimecut_headless::{EngineError, EngineErrorCode};

/// Exit codes are stable, documented, and never reused within a major
/// version. `0` is success; everything below is a failure class.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum ExitCode {
    /// Success.
    #[allow(dead_code)] // constructed only in the stability test
    Ok = 0,
    /// Project file missing, unreadable, or malformed JSON.
    ProjectIo = 2,
    /// Document violates the schema (scene payload not a `TScene`).
    ProjectInvalid = 3,
    /// Timeline evaluation failed (element times, params out of range).
    TimelineInvalid = 4,
    /// No GPU adapter available for compositing.
    GpuUnavailable = 5,
    /// Compositor/render failure after GPU init.
    RenderFailed = 6,
    /// Pixel output write failure (PNG encode, destination unwritable).
    OutputWrite = 7,
    /// Unmapped engine error (defensive; report as bug).
    EngineUnclassified = 60,
    /// Unexpected internal error (bug; report with stderr trace).
    Internal = 70,
}

impl From<CliError> for ExitCode {
    fn from(error: CliError) -> Self {
        match error {
            CliError::ProjectIo(_) => Self::ProjectIo,
            CliError::ProjectInvalid(_) => Self::ProjectInvalid,
            CliError::TimelineInvalid(_) => Self::TimelineInvalid,
            CliError::GpuUnavailable(_) => Self::GpuUnavailable,
            CliError::RenderFailed(_) => Self::RenderFailed,
            CliError::OutputWrite(_) => Self::OutputWrite,
            CliError::Engine(_) => Self::EngineUnclassified,
            CliError::Internal(_) => Self::Internal,
        }
    }
}

#[derive(Debug, Clone, thiserror::Error)]
pub enum CliError {
    #[error("project io: {0}")]
    ProjectIo(String),
    #[error("project invalid: {0}")]
    ProjectInvalid(String),
    #[error("timeline invalid: {0}")]
    TimelineInvalid(String),
    #[error("gpu unavailable: {0}")]
    GpuUnavailable(String),
    #[error("render failed: {0}")]
    RenderFailed(String),
    #[error("output write: {0}")]
    OutputWrite(String),
    /// Engine errors carry their own closed-set code; the message is
    /// preserved verbatim on stderr.
    #[error("engine: {0}")]
    Engine(String),
    #[error("internal: {0}")]
    Internal(String),
}

impl CliError {
    pub fn exit_code(&self) -> i32 {
        ExitCode::from(self.clone()) as i32
    }
}

impl From<std::io::Error> for CliError {
    fn from(error: std::io::Error) -> Self {
        Self::ProjectIo(error.to_string())
    }
}

impl From<EngineError> for CliError {
    fn from(error: EngineError) -> Self {
        // Engine errors from session/document handling are project-shape
        // failures except render-class codes, which map to RenderFailed.
        if matches!(error.code, EngineErrorCode::RenderFailed) {
            Self::RenderFailed(error.message)
        } else {
            Self::Engine(serde_json::to_string(&error).unwrap_or_else(|_| error.to_string()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes_are_stable_and_disjoint() {
        let codes = [
            ExitCode::Ok,
            ExitCode::ProjectIo,
            ExitCode::ProjectInvalid,
            ExitCode::TimelineInvalid,
            ExitCode::GpuUnavailable,
            ExitCode::RenderFailed,
            ExitCode::OutputWrite,
            ExitCode::EngineUnclassified,
            ExitCode::Internal,
        ];
        let values: Vec<i32> = codes.iter().map(|c| *c as i32).collect();
        for (index, value) in values.iter().enumerate() {
            // Distinct from every other code (success included).
            for (other_index, other) in values.iter().enumerate() {
                if index != other_index {
                    assert_ne!(value, other, "exit codes must be disjoint");
                }
            }
            // Documented contract: success is 0, failure classes non-zero.
            if index == 0 {
                assert_eq!(*value, 0);
            } else {
                assert_ne!(*value, 0);
            }
        }
    }

    #[test]
    fn engine_render_error_maps_to_render_failed() {
        let error = EngineError::new(EngineErrorCode::RenderFailed, String::from("boom"));
        assert_eq!(
            CliError::from(error).exit_code(),
            ExitCode::RenderFailed as i32
        );
    }
}
