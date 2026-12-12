use serde::Serialize;

use crate::FrameRate;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFramePolicy {
    pub requested_time_seconds: f64,
    pub quantized_time_seconds: f64,
    pub duration_seconds: f64,
    pub sample_index: u64,
    pub valid: bool,
    pub coverage_end_seconds: Option<f64>,
}

/// Stable logical identity for a media track. The native media ID is opaque
/// and must never be synthesized or modified to select a track.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTrackIdentity {
    pub media_id: String,
    pub native_media_id: String,
    pub decoder_media_id: String,
    pub track_index: u32,
}

/// Compute requested-time presentation policy from an exact rational FPS.
/// The optional timestamp identifies the picture held by the cache in source seconds.
pub fn native_frame_policy(
    requested_time_seconds: f64,
    frame_rate: FrameRate,
    cached_frame_timestamp_seconds: Option<f64>,
    cached_frame_duration_seconds: Option<f64>,
) -> Option<NativeFramePolicy> {
    let fps = frame_rate.as_f64()?;
    if !requested_time_seconds.is_finite() || fps <= 0.0 {
        return None;
    }
    let quantized_time_seconds = requested_time_seconds.max(0.0);
    let coverage_end_seconds=cached_frame_timestamp_seconds.zip(cached_frame_duration_seconds)
        .filter(|(pts,duration)|pts.is_finite()&&duration.is_finite()&&*duration>0.0)
        .map(|(pts,duration)|pts+duration).filter(|end|end.is_finite());
    let valid = cached_frame_timestamp_seconds.is_some_and(|timestamp| {
        if let Some(end)=coverage_end_seconds {
            // Presentation intervals are left-inclusive and right-exclusive.
            // One microsecond accommodates the f32 host frame-time boundary,
            // without letting the old frame cover the next sample boundary.
            requested_time_seconds+1e-6>=timestamp && requested_time_seconds<end-1e-6
        } else {native_frame_valid(requested_time_seconds,timestamp,frame_rate)}
    });
    Some(NativeFramePolicy {
        requested_time_seconds,
        quantized_time_seconds,
        duration_seconds: 1.0 / fps,
        sample_index: (quantized_time_seconds * fps).floor() as u64,
        valid,
        coverage_end_seconds,
    })
}

/// Existing cache tolerance: strictly less than half a frame interval.
pub fn native_frame_valid(
    requested_time_seconds: f64,
    cached_frame_timestamp_seconds: f64,
    frame_rate: FrameRate,
) -> bool {
    let Some(fps) = frame_rate.as_f64() else {
        return false;
    };
    requested_time_seconds.is_finite()
        && cached_frame_timestamp_seconds.is_finite()
        && fps > 0.0
        && (requested_time_seconds - cached_frame_timestamp_seconds).abs() < 0.5 / fps
}

/// Select an explicit track and derive the existing codec host decoder key.
/// The `:rear` suffix is a logical decoder-session convention, not a GPU
/// handle; `native_media_id` remains the opaque codec-owned base ID.
pub fn select_native_track(
    media_id: &str,
    native_media_id: &str,
    track_count: u32,
    track_index: u32,
) -> Option<NativeTrackIdentity> {
    if media_id.is_empty() || native_media_id.is_empty() || track_index >= track_count {
        return None;
    }
    Some(NativeTrackIdentity {
        media_id: media_id.to_owned(),
        native_media_id: native_media_id.to_owned(),
        decoder_media_id: if track_index == 1 {
            format!("{native_media_id}:rear")
        } else {
            native_media_id.to_owned()
        },
        track_index,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fractional_fps_duration_sample_index_and_negative_time() {
        let fps = FrameRate::FPS_29_97;
        let policy = native_frame_policy(1.0, fps, Some(1.0),None).unwrap();
        assert!((policy.duration_seconds - 1001.0 / 30000.0).abs() < 1e-12);
        assert_eq!(policy.sample_index, 29);
        let negative = native_frame_policy(-0.1, fps, Some(-0.1),None).unwrap();
        assert_eq!(negative.sample_index, 0);
    }

    #[test]
    fn validity_uses_strict_half_frame_boundary() {
        let fps = FrameRate::FPS_25;
        assert!(native_frame_valid(1.0, 1.0 + 0.019, fps));
        assert!(!native_frame_valid(1.0, 1.0 + 0.02, fps));
        assert!(!native_frame_valid(-1.0, f64::NAN, fps));
    }

    #[test]
    fn decoded_duration_owns_vfr_coverage_and_the_clock_frontier() {
        let policy=native_frame_policy(1.07,FrameRate::FPS_25,Some(1.0),Some(0.1)).unwrap();
        assert!(policy.valid);
        assert_eq!(policy.coverage_end_seconds,Some(1.1));
        assert!(!native_frame_policy(1.1,FrameRate::FPS_25,Some(1.0),Some(0.1)).unwrap().valid);
        assert!(!native_frame_policy(0.99,FrameRate::FPS_25,Some(1.0),Some(0.1)).unwrap().valid);
    }

    #[test]
    fn explicit_track_identity_preserves_opaque_handle_and_checks_index() {
        let identity = select_native_track("asset", "opaque://native-1", 2, 1).unwrap();
        assert_eq!(identity.media_id, "asset");
        assert_eq!(identity.native_media_id, "opaque://native-1");
        assert_eq!(identity.track_index, 1);
        assert!(select_native_track("asset", "opaque://native-1", 2, 2).is_none());
        assert!(select_native_track("asset", "", 2, 0).is_none());
    }
}
