use wasm_bindgen::prelude::*;

use rimecut_headless::{ExportJobController as RustExportJobController, ExportJobRequest};

#[wasm_bindgen(js_name = ExportJobController)]
pub struct WasmExportJobController {
    inner: RustExportJobController,
}

#[wasm_bindgen(js_class = ExportJobController)]
impl WasmExportJobController {
    #[wasm_bindgen(constructor)]
    pub fn new(
        request_json: &str,
        document_json: &str,
    ) -> Result<WasmExportJobController, JsError> {
        let request: ExportJobRequest = serde_json::from_str(request_json)
            .map_err(|error| JsError::new(&format!("invalid export request: {error}")))?;
        let document: serde_json::Value = serde_json::from_str(document_json)
            .map_err(|error| JsError::new(&format!("invalid export document: {error}")))?;
        let inner = RustExportJobController::new(request, document).map_err(|error| {
            JsError::new(&format!("export controller creation failed: {error}"))
        })?;
        Ok(Self { inner })
    }

    #[wasm_bindgen(js_name = nextActionJson)]
    pub fn next_action_json(&mut self) -> Result<String, JsError> {
        serde_json::to_string(&self.inner.next_action())
            .map_err(|error| JsError::new(&format!("export action serialization failed: {error}")))
    }

    #[wasm_bindgen(js_name = acknowledgeJson)]
    pub fn acknowledge_json(&mut self, acknowledgement_json: &str) -> Result<String, JsError> {
        self.inner
            .acknowledge_json(acknowledgement_json)
            .map_err(|error| JsError::new(&format!("export acknowledgement failed: {error}")))
    }

    #[wasm_bindgen(js_name = requestCancel)]
    pub fn request_cancel(&mut self) -> Result<String, JsError> {
        self.inner
            .request_cancel()
            .map_err(|error| JsError::new(&format!("export cancellation failed: {error}")))
    }

    #[wasm_bindgen(js_name = snapshotJson)]
    pub fn snapshot_json(&self) -> Result<String, JsError> {
        self.inner
            .snapshot_json()
            .map_err(|error| JsError::new(&format!("export snapshot failed: {error}")))
    }
}
