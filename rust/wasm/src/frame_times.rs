use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = matchFrameExposureCenters)]
pub fn match_frame_exposure_centers_wasm(
    pts: &[f64],
    exposure_times: &[f64],
    shutter_us: &[f64],
) -> Option<Vec<f64>> {
    time::match_frame_exposure_centers(pts, exposure_times, shutter_us)
}

/// Only the encoded record crosses JSON; timestamps use typed arrays.
#[wasm_bindgen(js_name = encodeVideoFrameTimesJson)]
pub fn encode_video_frame_times_json(times: &[f64]) -> Result<String, JsValue> {
    let encoded = time::encode_video_frame_times(times).map_err(|e| JsValue::from_str(&e))?;
    serde_json::to_string(&encoded).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen(js_name = decodeVideoFrameTimes)]
pub fn decode_video_frame_times_wasm(
    encoding: &str,
    count: f64,
    data: &str,
) -> Result<Vec<f64>, JsValue> {
    if !count.is_finite()
        || count < 0.0
        || count.fract() != 0.0
        || count > 9_007_199_254_740_991.0
        || count > usize::MAX as f64
    {
        return Err(JsValue::from_str("Invalid video frame timing count"));
    }
    time::decode_video_frame_times(encoding, count as usize, data)
        .map_err(|e| JsValue::from_str(&e))
}

/// Legacy arrays enter the same Rust boundary without JSON numeric conversion.
#[wasm_bindgen(js_name = copyVideoFrameTimes)]
pub fn copy_video_frame_times(times: &[f64]) -> Result<Vec<f64>, JsValue> {
    let mut result = Vec::new();
    result
        .try_reserve_exact(times.len())
        .map_err(|_| JsValue::from_str("Video frame timing allocation failed"))?;
    result.extend_from_slice(times);
    Ok(result)
}
