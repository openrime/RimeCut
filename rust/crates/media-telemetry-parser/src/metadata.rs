use serde::Serialize;
use serde_json::Value;

/// Metadata consumed by the gyro/stabilization plugin.
///
/// Optional values use `Value` rather than typed fields intentionally: the
/// parser's telemetry is already a JSON-shaped boundary, and this preserves
/// the distinction between an absent JavaScript property and an explicit
/// `null` value when the metadata is serialized.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GyroMetadata {
    pub has_imu: bool,
    pub has_quaternions: bool,
    pub has_current_orientations: bool,
    pub has_stabilization_targets: bool,
    pub default_sync_offset_ms: i64,
    pub sync_video_track: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_timestamp_anchor: Option<&'static str>,
    pub sample_rate: f64,
    pub sample_count: usize,
    pub imu_data_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lens_profile: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera_model: Option<Value>,
    pub video_width: u32,
    pub video_height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imu_orientation: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_readout_time: Option<f64>,
    pub frame_readout_direction: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_camera_stabilizer: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dual_lens_calibration: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpsMetadata {
    pub has_gps: bool,
    pub has_quaternions: bool,
    pub sample_count: usize,
    pub sample_rate: f64,
    pub bbox: GpsBoundingBox,
    pub duration_sec: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera_model: Option<Value>,
    pub gps_data_ref: String,
    /// GPS timestamp time base carried from the parsed telemetry
    /// (`source-video` or `unix`). Absent for legacy parses.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gps_time_base: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpsBoundingBox {
    pub min_lat: f64,
    pub max_lat: f64,
    pub min_lon: f64,
    pub max_lon: f64,
}

fn array<'a>(telemetry: &'a Value, key: &str) -> &'a [Value] {
    telemetry
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn timestamp_us(sample: &Value) -> Option<f64> {
    sample.get("timestamp_us").and_then(Value::as_f64)
}

/// Return JavaScript-like truthiness for values at this JSON boundary.
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        // JavaScript arrays and objects are truthy, including empty ones.
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn optional_value(telemetry: &Value, key: &str) -> Option<Value> {
    telemetry.get(key).cloned()
}

/// Return the native gyro metadata defaults used by the TS shim.
pub fn gyro_sync_defaults(name: &str) -> (i64, u32) {
    if name.to_ascii_lowercase().ends_with(".osv") {
        (0, 1)
    } else {
        (0, 0)
    }
}

/// Build the gyro metadata object from the serde-json telemetry boundary.
pub fn build_gyro_metadata(
    telemetry: &Value,
    name: &str,
    media_id: &str,
    width: u32,
    height: u32,
    fallback_frame_readout_time: Option<f64>,
) -> Option<Value> {
    let imu = array(telemetry, "imu");
    let quaternions = array(telemetry, "quaternions");
    let current_orientations = array(telemetry, "currentOrientations");
    let stabilization_targets = array(telemetry, "stabilizationTargets");
    let has_imu = !imu.is_empty();
    let has_quaternions = !quaternions.is_empty();
    let has_current_orientations = !current_orientations.is_empty();
    let has_stabilization_targets = !stabilization_targets.is_empty();
    let has_dual_lens_calibration = telemetry.get("dualLensCalibration").is_some_and(is_truthy);

    if !has_imu
        && !has_quaternions
        && !has_current_orientations
        && !has_stabilization_targets
        && !has_dual_lens_calibration
    {
        return None;
    }

    // Match the TS precedence exactly: IMU, then ordinary quaternions, then
    // current orientations. Stabilization targets are availability metadata,
    // not the source for sampleCount/sampleRate.
    let samples = if has_imu {
        imu
    } else if has_quaternions {
        quaternions
    } else {
        current_orientations
    };
    let mut sample_rate = 0.0;
    if samples.len() > 1 {
        if let (Some(first), Some(last)) = (
            timestamp_us(&samples[0]),
            timestamp_us(&samples[samples.len() - 1]),
        ) {
            let duration_us = last - first;
            if duration_us > 0.0 {
                sample_rate = samples.len() as f64 / duration_us * 1e6;
            }
        }
    }

    let packed_readout = telemetry
        .get("frameReadoutTime")
        .and_then(Value::as_f64)
        .or(fallback_frame_readout_time)
        .unwrap_or(0.0);
    let packed_magnitude = packed_readout.abs();
    let horizontal = packed_magnitude >= 10_000.0;
    let frame_readout_time = if horizontal {
        packed_magnitude - 10_000.0
    } else {
        packed_magnitude
    };
    let frame_readout_direction = if horizontal {
        if packed_readout < 0.0 {
            "right-to-left"
        } else {
            "left-to-right"
        }
    } else if packed_readout < 0.0 {
        "bottom-to-top"
    } else {
        "top-to-bottom"
    }
    .to_string();
    let (default_sync_offset_ms, sync_video_track) = gyro_sync_defaults(name);
    let frame_timestamp_anchor = if name.to_ascii_lowercase().ends_with(".osv") {
        Some("readout-start")
    } else if has_quaternions
        && !has_imu
        && telemetry.get("cameraBrand").and_then(Value::as_str) == Some("DJI")
        && telemetry.get("cameraModel").and_then(Value::as_str) == Some("OsmoAction4")
    {
        Some("readout-center")
    } else {
        None
    };

    let metadata = GyroMetadata {
        has_imu,
        has_quaternions,
        has_current_orientations,
        has_stabilization_targets,
        default_sync_offset_ms,
        sync_video_track,
        frame_timestamp_anchor,
        sample_rate,
        sample_count: samples.len(),
        imu_data_ref: media_id.to_string(),
        lens_profile: optional_value(telemetry, "lens"),
        camera_model: optional_value(telemetry, "cameraModel"),
        video_width: width,
        video_height: height,
        imu_orientation: optional_value(telemetry, "imuOrientation"),
        frame_readout_time: (frame_readout_time > 0.0).then_some(frame_readout_time),
        frame_readout_direction,
        in_camera_stabilizer: optional_value(telemetry, "inCameraStabilizer"),
        dual_lens_calibration: optional_value(telemetry, "dualLensCalibration"),
    };
    serde_json::to_value(metadata).ok()
}

/// Build GPS/map metadata from the serde-json telemetry boundary.
pub fn build_gps_metadata(telemetry: &Value, media_id: &str) -> Option<Value> {
    let gps = array(telemetry, "gps");
    if gps.is_empty() {
        return None;
    }

    let mut min_lat = f64::INFINITY;
    let mut max_lat = f64::NEG_INFINITY;
    let mut min_lon = f64::INFINITY;
    let mut max_lon = f64::NEG_INFINITY;
    for point in gps {
        let (Some(lat), Some(lon)) = (
            point.get("lat").and_then(Value::as_f64),
            point.get("lon").and_then(Value::as_f64),
        ) else {
            // Valid parser output always has lat/lon. Keeping the boundary
            // total avoids panics if a caller hands us malformed JSON.
            continue;
        };
        min_lat = min_lat.min(lat);
        max_lat = max_lat.max(lat);
        min_lon = min_lon.min(lon);
        max_lon = max_lon.max(lon);
    }
    let span_us = if gps.len() > 1 {
        match (timestamp_us(&gps[0]), timestamp_us(&gps[gps.len() - 1])) {
            (Some(first), Some(last)) => last - first,
            _ => 0.0,
        }
    } else {
        0.0
    };
    let positive_span = span_us > 0.0;
    let sample_rate = telemetry
        .get("gpsSamplingRateHz")
        .filter(|value| !value.is_null())
        .and_then(Value::as_f64)
        .unwrap_or_else(|| {
            if positive_span {
                (gps.len() - 1) as f64 / span_us * 1e6
            } else {
                0.0
            }
        });
    let metadata = GpsMetadata {
        has_gps: true,
        has_quaternions: !array(telemetry, "quaternions").is_empty(),
        sample_count: gps.len(),
        sample_rate,
        bbox: GpsBoundingBox {
            min_lat,
            max_lat,
            min_lon,
            max_lon,
        },
        duration_sec: if positive_span { span_us / 1e6 } else { 0.0 },
        camera_model: optional_value(telemetry, "cameraModel"),
        gps_data_ref: media_id.to_string(),
        gps_time_base: optional_value(telemetry, "gpsTimeBase"),
    };
    serde_json::to_value(metadata).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn metadata(telemetry: Value) -> Value {
        build_gyro_metadata(&telemetry, "x.mp4", "id", 1920, 1080, None).expect("gyro metadata")
    }

    #[test]
    fn sync_defaults_match_osv_rule() {
        assert_eq!(gyro_sync_defaults("clip.OSV"), (0, 1));
        assert_eq!(gyro_sync_defaults("clip.mp4"), (0, 0));
    }

    #[test]
    fn time_anchor_is_specific_to_the_detected_telemetry() {
        let mut telemetry = json!({
            "cameraBrand": "DJI",
            "cameraModel": "OsmoAction4",
            "quaternions": [{"timestamp_us": 0}],
        });
        assert_eq!(metadata(telemetry.clone())["frameTimestampAnchor"], "readout-center");
        telemetry["cameraModel"] = json!("OsmoAction5");
        assert!(metadata(telemetry.clone()).get("frameTimestampAnchor").is_none());
        assert_eq!(
            build_gyro_metadata(&telemetry, "clip.OSV", "id", 1920, 1080, None)
                .expect("gyro metadata")["frameTimestampAnchor"],
            "readout-start"
        );
    }

    #[test]
    fn gyro_presence_and_sample_source_precedence() {
        assert!(build_gyro_metadata(&json!({}), "x.mp4", "id", 1, 2, None).is_none());
        assert!(
            build_gyro_metadata(
                &json!({"dualLensCalibration": {"projectionModel": "equidistant"}}),
                "x.mp4",
                "id",
                1,
                2,
                None,
            )
            .is_some()
        );

        let imu = metadata(json!({"imu": [{"timestamp_us": 0}, {"timestamp_us": 5000}]}));
        assert_eq!(imu["hasImu"], true);
        assert_eq!(imu["sampleCount"], 2);
        assert_eq!(imu["sampleRate"], 400.0);

        let quaternions = metadata(json!({
            "quaternions": [{"timestamp_us": 0}, {"timestamp_us": 5000}]
        }));
        assert_eq!(quaternions["hasQuaternions"], true);
        assert_eq!(quaternions["sampleCount"], 2);

        let orientations = metadata(json!({
            "currentOrientations": [{"timestamp_us": 0}, {"timestamp_us": 5000}]
        }));
        assert_eq!(orientations["hasCurrentOrientations"], true);
        assert_eq!(orientations["sampleCount"], 2);
    }

    #[test]
    fn gyro_single_sample_rate_is_zero() {
        let output = metadata(json!({"imu": [{"timestamp_us": 0}]}));
        assert_eq!(output["sampleRate"], 0.0);
    }

    #[test]
    fn frame_readout_encodes_orientation_and_time() {
        let cases = [
            (15000.0, 5000.0, "left-to-right"),
            (-15000.0, 5000.0, "right-to-left"),
            (5000.0, 5000.0, "top-to-bottom"),
            (-5000.0, 5000.0, "bottom-to-top"),
        ];
        for (packed, time, direction) in cases {
            let output = metadata(json!({
                "imu": [{"timestamp_us": 0}],
                "frameReadoutTime": packed,
            }));
            assert_eq!(output["frameReadoutTime"], time);
            assert_eq!(output["frameReadoutDirection"], direction);
        }
        let output = metadata(json!({
            "imu": [{"timestamp_us": 0}],
            "frameReadoutTime": 10000,
        }));
        assert!(!output.as_object().unwrap().contains_key("frameReadoutTime"));
    }

    #[test]
    fn fallback_readout_is_used_only_when_telemetry_readout_is_absent() {
        let telemetry = json!({"imu": [{"timestamp_us": 0}]});
        let fallback = build_gyro_metadata(&telemetry, "x.mp4", "id", 1, 2, Some(-15000.0))
            .expect("fallback metadata");
        assert_eq!(fallback["frameReadoutTime"], 5000.0);
        assert_eq!(fallback["frameReadoutDirection"], "right-to-left");

        let telemetry = json!({"imu": [{"timestamp_us": 0}], "frameReadoutTime": 5000.0});
        let telemetry_value = build_gyro_metadata(&telemetry, "x.mp4", "id", 1, 2, Some(-15000.0))
            .expect("telemetry metadata");
        assert_eq!(telemetry_value["frameReadoutDirection"], "top-to-bottom");
    }

    #[test]
    fn gps_bbox_and_sampling_policy() {
        let telemetry = json!({
            "gps": [
                {"timestamp_us": 0, "lat": 31, "lon": 123},
                {"timestamp_us": 1000000, "lat": 32, "lon": 121},
                {"timestamp_us": 2000000, "lat": 30, "lon": 124},
                {"timestamp_us": 3000000, "lat": 33, "lon": 122},
            ],
        });
        let output = build_gps_metadata(&telemetry, "id").expect("gps metadata");
        assert_eq!(output["sampleRate"], 1.0);
        assert_eq!(output["durationSec"], 3.0);
        assert_eq!(
            output["bbox"],
            json!({"minLat": 30.0, "maxLat": 33.0, "minLon": 121.0, "maxLon": 124.0})
        );

        let overridden = json!({
            "gps": [
                {"timestamp_us": 0, "lat": 1, "lon": 2},
                {"timestamp_us": 1000000, "lat": 2, "lon": 3},
            ],
            "gpsSamplingRateHz": 12,
        });
        assert_eq!(
            build_gps_metadata(&overridden, "id").unwrap()["sampleRate"],
            12.0
        );
    }

    #[test]
    fn gps_single_and_empty_streams() {
        assert!(build_gps_metadata(&json!({"gps": []}), "id").is_none());
        let output = build_gps_metadata(
            &json!({"gps": [{"timestamp_us": 42, "lat": 1, "lon": 2}]}),
            "id",
        )
        .expect("single GPS point");
        assert_eq!(output["sampleRate"], 0.0);
        assert_eq!(output["durationSec"], 0.0);
    }

    #[test]
    fn gps_time_base_is_carried_into_map_metadata() {
        let telemetry = json!({
            "gpsTimeBase": "source-video",
            "gps": [
                {"timestamp_us": 5000000, "lat": 22.5, "lon": 113.9},
                {"timestamp_us": 6000000, "lat": 22.501, "lon": 113.901},
            ],
        });
        let output = build_gps_metadata(&telemetry, "id").expect("gps metadata");
        assert_eq!(output["gpsTimeBase"], "source-video");

        // Unmarked telemetry keeps the field absent rather than null.
        let unmarked = json!({"gps": [{"timestamp_us": 0, "lat": 1, "lon": 2}]});
        let output = build_gps_metadata(&unmarked, "id").expect("gps metadata");
        assert!(!output.as_object().unwrap().contains_key("gpsTimeBase"));
    }
}
