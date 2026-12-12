use serde::Deserialize;
use wasm_bindgen::prelude::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FramePolicyRequest {
    requested_time_seconds: f64,
    frame_rate: f64,
    cached_frame_timestamp_seconds: Option<f64>,
    cached_frame_duration_seconds: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackIdentityRequest {
    media_id: String,
    native_media_id: String,
    track_count: u32,
    track_index: u32,
}

/// JSON request: {requestedTimeSeconds,frameRate,cachedFrameTimestampSeconds?}.
#[wasm_bindgen(js_name = nativeMediaFramePolicyJson)]
pub fn native_media_frame_policy_json(request_json: &str) -> Option<String> {
    let request: FramePolicyRequest = serde_json::from_str(request_json).ok()?;
    let fps = time::FrameRate::from_media_fps(request.frame_rate).ok()?;
    let policy = time::native_frame_policy(
        request.requested_time_seconds,
        fps,
        request.cached_frame_timestamp_seconds,
        request.cached_frame_duration_seconds,
    )?;
    serde_json::to_string(&policy).ok()
}

/// JSON request: {mediaId,nativeMediaId,trackCount,trackIndex}.
#[wasm_bindgen(js_name = nativeVideoTrackIdentityJson)]
pub fn native_video_track_identity_json(request_json: &str) -> Option<String> {
    let request: TrackIdentityRequest = serde_json::from_str(request_json).ok()?;
    let identity = time::select_native_track(
        &request.media_id,
        &request.native_media_id,
        request.track_count,
        request.track_index,
    )?;
    serde_json::to_string(&identity).ok()
}
