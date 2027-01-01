use serde::Serialize;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tauri_rejection_preserves_core_fields_and_request() {
        let error = RenderCommandError::core(
            compositor::CompositorError::MissingTexture {
                texture_id: "source".into(),
            },
            "gpu_run_program_passes",
            4,
        )
        .with_request(Some("req-1"));
        let invoke: tauri::ipc::InvokeError = error.into();
        assert_eq!(invoke.0["code"], "missing-texture");
        assert_eq!(invoke.0["textureId"], "source");
        assert_eq!(invoke.0["requestId"], "req-1");
        assert_eq!(invoke.0["epoch"], 4);
        assert_eq!(invoke.0["retryable"], false);
    }
}

/// Native command context supplements, rather than replaces, core semantics.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderCommandError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub operation: &'static str,
    pub epoch: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub texture_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

impl RenderCommandError {
    pub fn with_request(mut self, request_id: Option<&str>) -> Self {
        self.request_id = request_id.filter(|id| id.len() <= 64).map(str::to_owned);
        self
    }

    pub fn core(error: compositor::CompositorError, operation: &'static str, epoch: u64) -> Self {
        let diagnostic = error.diagnostic();
        Self {
            code: diagnostic.code.to_owned(),
            message: diagnostic.message,
            retryable: false,
            operation,
            epoch,
            texture_id: diagnostic.texture_id,
            request_id: None,
        }
    }

    pub fn prepare(
        error: compositor::CompositorError,
        operation: &'static str,
        epoch: u64,
    ) -> Self {
        let diagnostic = error.diagnostic();
        Self {
            code: "frame-preparation-failed".to_owned(),
            message: diagnostic.message,
            retryable: false,
            operation,
            epoch,
            texture_id: diagnostic.texture_id,
            request_id: None,
        }
    }

    pub fn host(code: &str, message: String, operation: &'static str, epoch: u64) -> Self {
        Self {
            code: code.to_owned(),
            message,
            retryable: false,
            operation,
            epoch,
            texture_id: None,
            request_id: None,
        }
    }
}
