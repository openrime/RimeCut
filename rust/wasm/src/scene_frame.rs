use wasm_bindgen::prelude::*;

/// Build an authoritative, data-only frame descriptor from a raw scene request.
#[wasm_bindgen(js_name = buildSceneFrameJson)]
pub fn build_scene_frame_json(request_json: &str) -> String {
    let result = serde_json::from_str::<rimecut_timeline::scene_frame::SceneFrameRequest>(request_json)
        .map_err(|error| serde_json::json!({ "code": "invalid-request", "message": error.to_string() }))
        .and_then(|request| rimecut_timeline::scene_frame::build_scene_frame(&request)
            .map_err(|error| serde_json::json!({ "code": "frame-build-failed", "message": error.to_string() })))
        .and_then(|output| serde_json::to_string(&output)
            .map_err(|error| serde_json::json!({ "code": "serialization-failed", "message": error.to_string() })));
    match result {
        Ok(json) => json,
        Err(error) => serde_json::json!({ "error": error }).to_string(),
    }
}

/// Inventory every authored video source occurrence in a raw scene payload.
#[wasm_bindgen(js_name = collectSceneVideoInstancesJson)]
pub fn collect_scene_video_instances_json(payload_json: &str) -> String {
    let result = serde_json::from_str::<serde_json::Value>(payload_json)
        .map_err(|error| serde_json::json!({ "code": "invalid-request", "message": error.to_string() }))
        .and_then(|payload| rimecut_timeline::scene_frame::collect_scene_video_instances(&payload)
            .map_err(|error| serde_json::json!({ "code": "frame-build-failed", "message": error.to_string() })))
        .and_then(|instances| serde_json::to_string(&instances)
            .map_err(|error| serde_json::json!({ "code": "serialization-failed", "message": error.to_string() })));
    match result {
        Ok(json) => json,
        Err(error) => serde_json::json!({ "error": error }).to_string(),
    }
}

/// Resolve the same snapshot/tick before data-only provider shader contributions.
#[wasm_bindgen(js_name = resolveSceneFrameMetadataJson)]
pub fn resolve_scene_frame_metadata_json(request_json: &str) -> String {
    let result = serde_json::from_str::<rimecut_timeline::SceneFrameRequest>(request_json)
        .map_err(|error| error.to_string())
        .and_then(|request| {
            rimecut_timeline::resolve_scene_frame_metadata(&request)
                .map_err(|error| error.to_string())
        })
        .and_then(|output| serde_json::to_string(&output).map_err(|error| error.to_string()));
    match result {
        Ok(json) => json,
        Err(message) => {
            serde_json::json!({"error":{"code":"frame-resolve-failed","message":message}})
                .to_string()
        }
    }
}
