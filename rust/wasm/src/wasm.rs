// WASM console logger — 把 telemetry-parser 的 log::warn!/log::debug! 转发到浏览器 console
#[cfg(target_arch = "wasm32")]
mod wasm_logger {
    use std::sync::Once;
    static INIT: Once = Once::new();
    struct ConsoleLogger;
    impl log::Log for ConsoleLogger {
        fn enabled(&self, m: &log::Metadata) -> bool {
            m.level() <= log::Level::Debug
        }
        fn log(&self, r: &log::Record) {
            if self.enabled(r.metadata()) {
                let s = format!("[telemetry-parser][{}] {}", r.level(), r.args());
                web_sys::console::log_1(&s.into());
            }
        }
        fn flush(&self) {}
    }
    pub fn init() {
        INIT.call_once(|| {
            let _ = log::set_logger(&ConsoleLogger);
            log::set_max_level(log::LevelFilter::Debug);
        });
    }
}

#[cfg(any(test, target_arch = "wasm32"))]
#[cfg(target_arch = "wasm32")]
mod compositor;
#[cfg(target_arch = "wasm32")]
mod effects;
#[cfg(target_arch = "wasm32")]
mod export_job;
#[cfg(target_arch = "wasm32")]
mod frame_times;
#[cfg(target_arch = "wasm32")]
mod gpu;
#[cfg(target_arch = "wasm32")]
mod js_file_reader;
#[cfg(target_arch = "wasm32")]
mod masks;
#[cfg(target_arch = "wasm32")]
mod native_media_policy;
#[cfg(target_arch = "wasm32")]
mod perf;
#[cfg(target_arch = "wasm32")]
mod rasterizer;
#[cfg(target_arch = "wasm32")]
mod render_error;
#[cfg(target_arch = "wasm32")]
mod scene_frame;
#[cfg(target_arch = "wasm32")]
mod scopes;
#[cfg(target_arch = "wasm32")]
mod video_upload;
#[cfg(target_arch = "wasm32")]
mod telemetry;

#[cfg(target_arch = "wasm32")]
pub use compositor::*;
#[cfg(target_arch = "wasm32")]
pub use effects::*;
#[cfg(target_arch = "wasm32")]
pub use export_job::WasmExportJobController;
#[cfg(target_arch = "wasm32")]
pub use frame_times::*;
#[cfg(target_arch = "wasm32")]
pub use gpu::*;
#[cfg(target_arch = "wasm32")]
pub use masks::*;
#[cfg(target_arch = "wasm32")]
pub use native_media_policy::*;
#[cfg(target_arch = "wasm32")]
pub use perf::*;
#[cfg(target_arch = "wasm32")]
pub use rasterizer::*;
#[cfg(target_arch = "wasm32")]
pub use scene_frame::*;
#[cfg(target_arch = "wasm32")]
pub use scopes::*;
#[cfg(target_arch = "wasm32")]
pub use telemetry::*;

/// Return the media type for a filename extension, or `None` when unsupported.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = mediaTypeFromExtensionJson)]
pub fn media_type_from_extension_json(name: &str) -> Option<String> {
    rimecut_headless::media_type_from_extension(name)
}

/// Return the filename-specific gyro synchronization defaults as JSON.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = gyroSyncDefaultsJson)]
pub fn gyro_sync_defaults_json(name: &str) -> String {
    let (default_sync_offset_ms, sync_video_track) =
        media_telemetry_parser::gyro_sync_defaults(name);
    serde_json::json!({
        "defaultSyncOffsetMs": default_sync_offset_ms,
        "syncVideoTrack": sync_video_track,
    })
    .to_string()
}

/// Build gyro metadata. `request_json` is
/// `{telemetry,name,mediaId,width,height,fallbackFrameReadoutTime?}`; telemetry uses the parsed
/// `MediaTelemetry` JSON shape (camelCase metadata and timestamp_us samples).
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = buildGyroMetadataJson)]
pub fn build_gyro_metadata_json(request_json: &str) -> Option<String> {
    let request: serde_json::Value = serde_json::from_str(request_json).ok()?;
    let metadata = media_telemetry_parser::build_gyro_metadata(
        request.get("telemetry")?,
        request.get("name")?.as_str()?,
        request.get("mediaId")?.as_str()?,
        u32::try_from(request.get("width")?.as_u64()?).ok()?,
        u32::try_from(request.get("height")?.as_u64()?).ok()?,
        request
            .get("fallbackFrameReadoutTime")
            .and_then(serde_json::Value::as_f64),
    )?;
    serde_json::to_string(&metadata).ok()
}

/// Build GPS metadata. `request_json` is `{telemetry,mediaId}` using the
/// parsed `MediaTelemetry` JSON shape (GPS points contain timestamp_us/lat/lon).
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = buildGpsMetadataJson)]
pub fn build_gps_metadata_json(request_json: &str) -> Option<String> {
    let request: serde_json::Value = serde_json::from_str(request_json).ok()?;
    let metadata = media_telemetry_parser::build_gps_metadata(
        request.get("telemetry")?,
        request.get("mediaId")?.as_str()?,
    )?;
    serde_json::to_string(&metadata).ok()
}
pub use time::*;

/// Compute native rectangle/ellipse mask geometry from a JSON request.
///
/// `request_json` is `{shape,centerX,centerY,width,height,scale,quad:{centerX,centerY,width,height}}`.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = maskShapeGeometryJson)]
pub fn mask_shape_geometry_json(request_json: &str) -> Option<String> {
    let request: serde_json::Value = serde_json::from_str(request_json).ok()?;
    let quad = request.get("quad")?;
    let number = |object: &serde_json::Value, key: &str| object.get(key)?.as_f64();
    let geometry = ::compositor::mask_shape_geometry(
        request.get("shape")?.as_str()?,
        number(&request, "centerX")?,
        number(&request, "centerY")?,
        number(&request, "width")?,
        number(&request, "height")?,
        number(&request, "scale")?,
        number(quad, "centerX")?,
        number(quad, "centerY")?,
        number(quad, "width")?,
        number(quad, "height")?,
    )?;
    serde_json::to_string(&geometry).ok()
}

/// Parse a supported CSS linear gradient into its shared texture recipe JSON.
fn serialize_linear_gradient_recipe<T: serde::Serialize>(
    recipe: &T,
) -> Result<String, serde_json::Error> {
    serde_json::to_string(recipe)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = parseLinearGradientJson)]
pub fn parse_linear_gradient_json(css: &str) -> Result<Option<String>, wasm_bindgen::JsValue> {
    ::compositor::parse_linear_gradient(css)
        .map(|recipe| {
            serialize_linear_gradient_recipe(&recipe).map_err(|error| {
                wasm_bindgen::JsValue::from_str(&format!(
                    "failed to serialize linear-gradient recipe: {error}"
                ))
            })
        })
        .transpose()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CssFontStringRequest {
    font_style: String,
    font_weight: String,
    font_size_px: f64,
    font_family: String,
}

fn parse_css_font_string_json(request_json: &str) -> Result<CssFontStringRequest, String> {
    serde_json::from_str(request_json)
        .map_err(|error| format!("invalid cssFontStringJson request: {error}"))
}

/// Build a canvas font string from `{fontStyle,fontWeight,fontSizePx,fontFamily}`.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = cssFontStringJson)]
pub fn css_font_string_json(request_json: &str) -> Result<String, wasm_bindgen::JsValue> {
    let request = parse_css_font_string_json(request_json)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error))?;
    Ok(::compositor::css_font_string(
        &request.font_style,
        &request.font_weight,
        request.font_size_px,
        &request.font_family,
    ))
}

fn parse_text_recipe_eligibility_json(
    request_json: &str,
) -> Result<::compositor::TextRecipeEligibility, String> {
    serde_json::from_str(request_json)
        .map_err(|error| format!("invalid textRecipeSupportsNativeJson request: {error}"))
}

/// Evaluate `{hasTextAnimation,hasBackground,textDecoration,rotate,scaleX,scaleY,fontWeight,fontStyle,textBaseline,color}`.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = textRecipeSupportsNativeJson)]
pub fn text_recipe_supports_native_json(request_json: &str) -> Result<bool, wasm_bindgen::JsValue> {
    let params = parse_text_recipe_eligibility_json(request_json)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error))?;
    Ok(::compositor::text_recipe_supports_native(params))
}

/// Build the authoritative export schedule and optional audio-window plan.
#[cfg(test)]
mod json_boundary_tests {
    use super::{
        parse_css_font_string_json, parse_text_recipe_eligibility_json,
        serialize_linear_gradient_recipe,
    };

    #[test]
    fn css_font_request_rejects_malformed_json() {
        assert!(
            matches!(parse_css_font_string_json("{"), Err(error) if error.contains("invalid cssFontStringJson request"))
        );
    }

    #[test]
    fn text_recipe_request_rejects_malformed_json() {
        assert!(
            matches!(parse_text_recipe_eligibility_json("{"), Err(error) if error.contains("invalid textRecipeSupportsNativeJson request"))
        );
    }

    struct FailingRecipe;

    impl serde::Serialize for FailingRecipe {
        fn serialize<S>(&self, _serializer: S) -> Result<S::Ok, S::Error>
        where
            S: serde::Serializer,
        {
            Err(serde::ser::Error::custom(
                "injected recipe serialization failure",
            ))
        }
    }

    #[test]
    fn linear_gradient_recipe_serialization_returns_errors_to_the_caller() {
        assert!(serialize_linear_gradient_recipe(&FailingRecipe).is_err());
    }
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = buildExportPlanJson)]
pub fn build_export_plan_json(request_json: &str) -> Result<String, wasm_bindgen::JsValue> {
    let request: rimecut_timeline::ExportPlanRequest =
        serde_json::from_str(request_json).map_err(|error| {
            wasm_bindgen::JsValue::from_str(&format!("invalid export plan request: {error}"))
        })?;
    let plan = rimecut_timeline::build_export_plan(&request)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error.to_string()))?;
    let audio_windows = rimecut_timeline::export_audio_windows(&plan);
    serde_json::to_string(&serde_json::json!({
        "ticksPerFrame": plan.ticks_per_frame,
        "frameCount": plan.frame_count,
        "tailFrame": plan.tail_frame,
        "audioWindows": audio_windows,
    }))
    .map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("failed to serialize export plan: {error}"))
    })
}

/// Resolve the export video bitrate through the shared timeline ladder.
///
/// `request_json` is `{codec,quality,width,height,fps:{numerator,denominator}}`.
/// The response is `{"bitrate":N}` (bits per second) or `{"error":"..."}`.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = resolveExportBitrateJson)]
pub fn resolve_export_bitrate_json(request_json: &str) -> String {
    let request: rimecut_timeline::ExportBitrateRequest = match serde_json::from_str(request_json) {
        Ok(request) => request,
        Err(error) => {
            return serde_json::json!({
                "error": format!("invalid export bitrate request: {error}"),
            })
            .to_string();
        }
    };
    serde_json::json!({
        "bitrate": rimecut_timeline::resolve_export_bitrate(&request),
    })
    .to_string()
}

/// Resolve even-aligned export dimensions through the shared timeline policy.
///
/// `request_json` is `{resolutionHeight,renderWidth,renderHeight}`.
/// The response is `{"width":W,"height":H}` or `{"error":"..."}`.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = resolveExportDimensionsJson)]
pub fn resolve_export_dimensions_json(request_json: &str) -> String {
    let request: rimecut_timeline::ExportDimensionsRequest =
        match serde_json::from_str(request_json) {
            Ok(request) => request,
            Err(error) => {
                return serde_json::json!({
                    "error": format!("invalid export dimensions request: {error}"),
                })
                .to_string();
            }
        };
    let resolved = rimecut_timeline::resolve_export_dimensions(&request);
    serde_json::json!({
        "width": resolved.width,
        "height": resolved.height,
    })
    .to_string()
}

/// Map an export container format to its video codec.
///
/// The response is `{"codec":"avc"|"hevc"}` or `{"error":"..."}`.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = resolveExportCodecJson)]
pub fn resolve_export_codec_json(format: &str) -> String {
    match rimecut_timeline::resolve_export_codec(format) {
        Some(codec) => serde_json::json!({ "codec": codec }).to_string(),
        None => serde_json::json!({
            "error": format!("unsupported export format: {format}"),
        })
        .to_string(),
    }
}

/// Compute group resize patches using the shared native timeline math.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = computeGroupResizeJson)]
pub fn compute_group_resize_json(input_json: &str) -> Result<String, wasm_bindgen::JsValue> {
    rimecut_timeline::compute_group_resize_json(input_json)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error))
}

/// Resolve resize members from canonical raw tracks for the web gesture layer.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = buildResizeMembersJson)]
pub fn build_resize_members_json(input_json: &str) -> Result<String, wasm_bindgen::JsValue> {
    rimecut_timeline::build_resize_members_json(input_json)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error))
}

/// Resolve raw scene state through the shared native timeline owner.
///
/// `request_json` is `{ payload, time, canvas: { width, height,
/// positionScale }, mediaDims?, sourceRotations? }`. `mediaDims` maps media
/// ids to `[width, height]` or `{width, height}` values. Omit `canvas` to use
/// the 1920×1080, position-scale 1 geometry defaults.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = resolveSceneStateJson)]
pub fn resolve_scene_state_json(request_json: &str) -> Result<String, wasm_bindgen::JsValue> {
    let request: serde_json::Value = serde_json::from_str(request_json).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("invalid resolve scene state JSON: {error}"))
    })?;
    let payload = request.get("payload").unwrap_or(&request);
    let time = request
        .get("time")
        .and_then(serde_json::Value::as_f64)
        .unwrap_or(0.0);
    if !time.is_finite() || time.fract() != 0.0 || time.abs() > 9_007_199_254_740_991.0 {
        return Err(wasm_bindgen::JsValue::from_str(
            "resolve scene state: time must be a safe integer tick",
        ));
    }
    let canvas = request.get("canvas");
    let canvas_number = |key: &str, fallback: f64| {
        canvas
            .and_then(serde_json::Value::as_object)
            .and_then(|canvas| canvas.get(key))
            .and_then(serde_json::Value::as_f64)
            .unwrap_or(fallback)
    };
    let media_dims = request
        .get("mediaDims")
        .and_then(serde_json::Value::as_object)
        .map(|items| {
            items
                .iter()
                .filter_map(|(id, value)| {
                    let dimensions = if let Some(dimensions) = value.as_array() {
                        Some((dimensions.first()?.as_f64()?, dimensions.get(1)?.as_f64()?))
                    } else {
                        let dimensions = value.as_object()?;
                        Some((
                            dimensions.get("width")?.as_f64()?,
                            dimensions.get("height")?.as_f64()?,
                        ))
                    };
                    Some((id.clone(), dimensions?))
                })
                .collect::<std::collections::HashMap<_, _>>()
        });
    let source_rotations = request
        .get("sourceRotations")
        .and_then(serde_json::Value::as_object)
        .map(|items| {
            items
                .iter()
                .filter_map(|(id, value)| Some((id.clone(), value.as_f64()?)))
                .collect::<std::collections::HashMap<_, _>>()
        });
    let state = rimecut_timeline::resolve_scene_state_with_geometry(
        payload,
        time as i64,
        canvas_number("width", 1920.0),
        canvas_number("height", 1080.0),
        canvas_number("positionScale", 1.0),
        media_dims.as_ref(),
        source_rotations.as_ref(),
    )
    .map_err(|error| wasm_bindgen::JsValue::from_str(error.as_str()))?;
    serde_json::to_string(&state).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("serialize resolved scene state: {error}"))
    })
}

/// Execute a data-only edit through the same timeline owner as native/CLI.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = executeTimelineEditJson)]
pub fn execute_timeline_edit_json(
    document_json: &str,
    command_json: &str,
) -> Result<String, wasm_bindgen::JsValue> {
    let document = serde_json::from_str(document_json).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("invalid document JSON: {error}"))
    })?;
    let command = serde_json::from_str(command_json).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("invalid command JSON: {error}"))
    })?;
    let mut outcome = match rimecut_timeline::execute_edit_on_document(&document, &command) {
        rimecut_timeline::EditExecOutcome::Applied {
            scene_id,
            scene_payload,
        } => {
            serde_json::json!({ "status": "applied", "sceneId": scene_id, "scenePayload": scene_payload })
        }
        rimecut_timeline::EditExecOutcome::AppliedWithSettings {
            scene_id,
            scene_payload,
            project_settings,
        } => {
            serde_json::json!({ "status": "applied", "sceneId": scene_id, "scenePayload": scene_payload, "projectSettings": project_settings })
        }
        rimecut_timeline::EditExecOutcome::Rejected(error) => {
            serde_json::json!({ "status": "rejected", "reason": error.reason, "detail": error.detail })
        }
    };
    if let Some(scene_id) = outcome.get("sceneId").and_then(serde_json::Value::as_str) {
        match rimecut_timeline::synchronize_template_scene_snapshots(
            &document,
            scene_id,
            &outcome["scenePayload"],
        ) {
            Ok(related) => {
                match rimecut_timeline::finalize_semantic_edit_settings(
                    &document,
                    &command,
                    scene_id,
                    &outcome["scenePayload"],
                    &related,
                    outcome.get("projectSettings"),
                ) {
                    Ok(settings) => {
                        if let Some(settings) = settings {
                            outcome["projectSettings"] = settings;
                        }
                        if !related.is_empty() {
                            outcome["relatedScenes"] =
                                serde_json::to_value(related).map_err(|error| {
                                    wasm_bindgen::JsValue::from_str(&format!(
                                        "serialize related scenes: {error}"
                                    ))
                                })?;
                        }
                    }
                    Err(detail) => {
                        outcome = serde_json::json!({"status":"rejected","reason":"payload-invalid","detail":detail})
                    }
                }
            }
            Err(detail) => {
                outcome = serde_json::json!({"status":"rejected","reason":"payload-invalid","detail":detail})
            }
        }
    }
    serde_json::to_string(&outcome).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("serialize edit outcome: {error}"))
    })
}

/// Execute an atomic, data-only project transaction through the native owner.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = executeProjectTransactionJson)]
pub fn execute_project_transaction_json(
    document_json: &str,
    payload_json: &str,
) -> Result<String, wasm_bindgen::JsValue> {
    let document: rimecut_headless::ProjectDocument =
        serde_json::from_str(document_json).map_err(|error| {
            wasm_bindgen::JsValue::from_str(&format!("invalid document JSON: {error}"))
        })?;
    let raw: serde_json::Value = match serde_json::from_str(payload_json) {
        Ok(raw) => raw,
        Err(error) => return Ok(transaction_rejected("payload-invalid", &error.to_string())),
    };
    let result = match rimecut_headless::validate_project_transaction_payload(&raw) {
        Ok(()) => {
            let payload: rimecut_headless::ProjectTransactionPayload =
                match serde_json::from_value(raw) {
                    Ok(payload) => payload,
                    Err(error) => {
                        return Ok(transaction_rejected("payload-invalid", &error.to_string()));
                    }
                };
            match rimecut_headless::execute_project_transaction(document, &payload) {
                Ok(execution) => serde_json::to_value(execution),
                Err(rejection) => transaction_rejection_value(rejection),
            }
        }
        Err(rejection) => transaction_rejection_value(rejection),
    }
    .map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("serialize transaction outcome: {error}"))
    })?;
    serde_json::to_string(&result).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("serialize transaction outcome: {error}"))
    })
}

/// Reapply a native-generated business document delta without JSON Patch semantics.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = reapplyProjectDocumentDeltaJson)]
pub fn reapply_project_document_delta_json(
    document_json: &str,
    delta_json: &str,
    direction: &str,
) -> Result<String, wasm_bindgen::JsValue> {
    let document: rimecut_headless::ProjectDocument =
        serde_json::from_str(document_json).map_err(|error| {
            wasm_bindgen::JsValue::from_str(&format!("invalid document JSON: {error}"))
        })?;
    let delta: rimecut_headless::DocumentDelta = match serde_json::from_str(delta_json) {
        Ok(delta) => delta,
        Err(error) => return Ok(transaction_rejected("payload-invalid", &error.to_string())),
    };
    let direction = match direction {
        "undo" => rimecut_headless::DocumentDeltaDirection::Undo,
        "redo" => rimecut_headless::DocumentDeltaDirection::Redo,
        _ => {
            return Ok(transaction_rejected(
                "payload-invalid",
                "direction must be undo or redo",
            ));
        }
    };
    let outcome =
        match rimecut_headless::reapply_project_document_delta(document, &delta, direction) {
            Ok(result) => serde_json::to_value(result),
            Err(rejection) => transaction_rejection_value(rejection),
        }
        .map_err(|error| {
            wasm_bindgen::JsValue::from_str(&format!("serialize delta outcome: {error}"))
        })?;
    serde_json::to_string(&outcome).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("serialize delta outcome: {error}"))
    })
}

#[cfg(target_arch = "wasm32")]
fn transaction_rejected(reason: &str, detail: &str) -> String {
    serde_json::json!({"status":"rejected", "reason":reason, "detail":detail}).to_string()
}

#[cfg(target_arch = "wasm32")]
fn transaction_rejection_value(
    rejection: rimecut_headless::ProjectTransactionRejection,
) -> Result<serde_json::Value, serde_json::Error> {
    let mut value = serde_json::to_value(rejection)?;
    value["status"] = serde_json::Value::String("rejected".into());
    Ok(value)
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = migratePanoramaScenesJson)]
pub fn migrate_panorama_scenes_json(
    text: &str,
    aspect: f64,
) -> Result<String, wasm_bindgen::JsValue> {
    let mut scenes: Vec<serde_json::Value> = serde_json::from_str(text)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error.to_string()))?;
    for scene in &mut scenes {
        rimecut_timeline::migrate_panorama_scene(scene, aspect)
            .map_err(|error| wasm_bindgen::JsValue::from_str(&error))?;
    }
    serde_json::to_string(&scenes)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error.to_string()))
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = parseProjectFileJson)]
pub fn parse_project_file_json(text: &str) -> Result<String, wasm_bindgen::JsValue> {
    let document = rimecut_headless::parse_project_file(text).map_err(|error| {
        wasm_bindgen::JsValue::from_str(
            &serde_json::to_string(&error).unwrap_or_else(|_| error.to_string()),
        )
    })?;
    serde_json::to_string(&document)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error.to_string()))
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = serializeProjectFileJson)]
pub fn serialize_project_file_json(
    document_json: &str,
    include_locators: bool,
) -> Result<String, wasm_bindgen::JsValue> {
    let document = rimecut_headless::parse_project_file(document_json).map_err(|error| {
        wasm_bindgen::JsValue::from_str(
            &serde_json::to_string(&error).unwrap_or_else(|_| error.to_string()),
        )
    })?;
    rimecut_headless::serialize_project_file(&document, include_locators).map_err(|error| {
        wasm_bindgen::JsValue::from_str(
            &serde_json::to_string(&error).unwrap_or_else(|_| error.to_string()),
        )
    })
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = forkProjectDocumentJson)]
pub fn fork_project_document_json(
    document_json: &str,
    identity_json: &str,
) -> Result<String, wasm_bindgen::JsValue> {
    let document = serde_json::from_str(document_json).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("invalid project document: {error}"))
    })?;
    let identity = serde_json::from_str(identity_json).map_err(|error| {
        wasm_bindgen::JsValue::from_str(&format!("invalid project fork identity: {error}"))
    })?;
    let forked = rimecut_headless::fork_project_document(document, identity)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error))?;
    serde_json::to_string(&forked)
        .map_err(|error| wasm_bindgen::JsValue::from_str(&error.to_string()))
}
