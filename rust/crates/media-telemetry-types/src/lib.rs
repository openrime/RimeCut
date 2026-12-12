use serde::{Deserialize, Serialize};

pub mod transport;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GpsTimeBase {
    #[serde(rename = "source-video")]
    SourceVideo,
    #[serde(rename = "unix")]
    Unix,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeviceFrameTimingStatus {
    VerifiedIdentity,
    Mapped,
    Unavailable,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaTelemetry {
    pub camera_brand: Option<String>,
    pub camera_model: Option<String>,

    #[serde(rename = "imu")]
    pub imu_samples: Vec<ImuSample>,
    pub quaternions: Vec<QuaternionSample>,
    /// Device-computed smoothing target orientation, one sample per video frame.
    pub stabilization_targets: Vec<QuaternionSample>,
    /// Verified [source PTS, frame capture time] pairs in microseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_frame_times: Option<Vec<[i64; 2]>>,
    /// Absent in older metadata or when device replay does not apply.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_frame_timing_status: Option<DeviceFrameTimingStatus>,
    /// Device-computed integrated/current orientation, high-rate samples.
    pub current_orientations: Vec<QuaternionSample>,
    pub frame_exposure: Vec<FrameExposure>,
    #[serde(rename = "magnetometer")]
    pub magnetometer: Vec<MagnetometerSample>,

    #[serde(rename = "gps")]
    pub gps_track: Vec<GpsPoint>,

    /// Effective GPS sampling rate in Hz, derived from the raw stream's
    /// timestamp deltas. Used as a reference rate and fallback when
    /// explicit sample timestamp arrays are not available.
    /// `None` when the stream is empty or has fewer than 2 samples.
    pub gps_sampling_rate_hz: Option<f64>,
    /// Optional time base marker for GPS timestamps.
    /// 'source-video': timestamps are aligned to the video timeline.
    /// 'unix': timestamps are true Unix epoch UTC microseconds.
    /// When None, standard default epoch behavior is retained.
    #[serde(
        default,
        rename = "gpsTimeBase",
        skip_serializing_if = "Option::is_none"
    )]
    pub gps_time_base: Option<GpsTimeBase>,
    #[serde(rename = "lens")]
    pub lens_profile: Option<LensProfile>,
    pub frame_readout_time: Option<f64>,

    /// IMU 轴系字符串 (gyroflow 风格 "XYZ"/"yxZ"/...)
    /// 已经过 telemetry-parser 的 `Input::normalize_imu_orientation` 归一化，
    /// 用于把传感器原始三轴 [gx,gy,gz]/[ax,ay,az] 映射到 gyroflow 基准 "XYZ"。
    pub imu_orientation: Option<String>,

    #[serde(rename = "exposure")]
    pub exposure_track: Vec<ExposureSample>,

    /// 机内防抖状态。若相机在录制时启用了 EIS/RockSteady/HyperSmooth 等电子防抖，
    /// 此字段包含防抖模式名称（如 "RockSteady"、"HyperSmooth"）；
    /// 若未启用或无法检测，则为 None。
    pub in_camera_stabilizer: Option<String>,

    /// Dual-lens calibration for panoramic cameras.
    /// Contains per-lens intrinsics and the relative extrinsic quaternion.
    pub dual_lens_calibration: Option<DualLensCalibration>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ImuSample {
    pub timestamp_us: i64,
    pub gyro: [f64; 3],
    pub accel: [f64; 3],
}

#[derive(Clone, Serialize, Deserialize)]
pub struct QuaternionSample {
    pub timestamp_us: i64,
    pub w: f64,
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct MagnetometerSample {
    pub timestamp_us: i64,
    pub mag: [f64; 3],
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct FrameExposure {
    pub timestamp_us: i64,
    pub frame_index: u64,
    pub exposure_time_ms: f64,
    pub iso: f64,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct GpsPoint {
    pub timestamp_us: i64,
    pub lat: f64,
    pub lon: f64,
    pub alt: f64,
    pub speed: Option<f64>,
    /// Positional Dilution of Precision when the source emits it
    /// (GoPro GPS9 only, so far). Lower = better; a downstream filter
    /// drops samples above a user-chosen threshold.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dop: Option<f64>,
    /// `true` when the GPS receiver had a 2D/3D fix at this sample.
    /// Rows with `is_acquired: false` occupy their video-timeline slot
    /// so downstream marker sync stays intact, but the map should
    /// skip to the nearest acquired neighbour when displaying them.
    #[serde(rename = "isAcquired")]
    pub is_acquired: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ExposureSample {
    pub timestamp_us: i64,
    pub iso: Option<u32>,
    #[serde(rename = "shutterSpeed")]
    pub shutter_speed: Option<f64>,
    #[serde(rename = "whiteBalance")]
    pub white_balance: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensProfile {
    pub camera_matrix: [f64; 4],
    pub distortion_coeffs: Vec<f64>,
    pub calib_width: u32,
    pub calib_height: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerLensCalibration {
    pub fx: f64,
    pub fy: f64,
    pub cx: f64,
    pub cy: f64,
    /// Camera-model xi parameter. 0.0 if not applicable.
    pub xi: f64,
    /// Double Sphere alpha. None for MEI/equidistant calibration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alpha: Option<f64>,
    pub radial_distortion: Vec<f64>,
    pub tangential_distortion: Vec<f64>,
    pub calib_width: u32,
    pub calib_height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LensProjectionModel {
    Equidistant,
    Mei,
    DoubleSphere,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InsvOmniLens {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_size: Option<[f64; 2]>,
    pub focal: [f64; 2],
    pub center: [f64; 2],
    pub angles_deg: [f64; 3],
    pub xi: f64,
    pub distortion: [f64; 13],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DualLensCalibration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insv_omni_v6: Option<[InsvOmniLens; 2]>,
    pub projection_model: LensProjectionModel,
    pub primary: PerLensCalibration,
    pub secondary: PerLensCalibration,
    /// Quaternion (w, x, y, z): rotation of secondary relative to primary.
    /// Pure mounting misalignment — the 180° flip is NOT included.
    /// Identity [1, 0, 0, 0] = perfect alignment.
    pub secondary_to_primary_q: [f64; 4],
    /// Optional absolute world-to-camera rotations used by projection models
    /// that need each lens pose rather than only their relative alignment.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_world_to_camera_q: Option<[f64; 4]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secondary_world_to_camera_q: Option<[f64; 4]>,
    /// False when source metadata changes calibration between frames.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinate_fingerprint_static: Option<bool>,
    /// Reference-to-camera translations in the source extrinsic length unit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_world_to_camera_t: Option<[f64; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secondary_world_to_camera_t: Option<[f64; 3]>,
    /// Optional device or format-specific stabilization target orientation basis (w, x, y, z).
    /// When present, used directly as the reference basis for stabilization.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_basis: Option<[f64; 4]>,
}

#[cfg(test)]
mod dual_lens_coordinate_tests {
    use super::*;

    fn lens() -> PerLensCalibration {
        PerLensCalibration {
            fx: 1000.0,
            fy: 1000.0,
            cx: 500.0,
            cy: 500.0,
            xi: 0.0,
            alpha: None,
            radial_distortion: vec![0.0, 0.0, 0.0],
            tangential_distortion: vec![0.0, 0.0],
            calib_width: 1000,
            calib_height: 1000,
        }
    }

    fn calibration() -> DualLensCalibration {
        DualLensCalibration {
            insv_omni_v6: None,
            projection_model: LensProjectionModel::Mei,
            primary: lens(),
            secondary: lens(),
            secondary_to_primary_q: [1.0, 0.0, 0.0, 0.0],
            primary_world_to_camera_q: None,
            secondary_world_to_camera_q: None,
            coordinate_fingerprint_static: None,
            primary_world_to_camera_t: None,
            secondary_world_to_camera_t: None,
            target_basis: None,
        }
    }

    #[test]
    fn serializes_online_coordinate_contract_fields_as_camel_case() {
        let mut calibration = calibration();
        calibration.coordinate_fingerprint_static = Some(true);
        calibration.primary_world_to_camera_t = Some([1.0, 2.0, 3.0]);
        calibration.secondary_world_to_camera_t = Some([-1.0, 2.0, -3.2]);

        let value = serde_json::to_value(&calibration).expect("serialize calibration");

        assert_eq!(value["coordinateFingerprintStatic"], true);
        assert_eq!(
            value["primaryWorldToCameraT"],
            serde_json::json!([1.0, 2.0, 3.0])
        );
        assert_eq!(
            value["secondaryWorldToCameraT"],
            serde_json::json!([-1.0, 2.0, -3.2])
        );
        assert!(value.get("targetBasis").is_none());
    }

    #[test]
    fn missing_optional_coordinate_fields_deserialize_to_none() {
        let value = serde_json::to_value(calibration()).expect("serialize calibration");
        assert!(value.get("coordinateFingerprintStatic").is_none());
        assert!(value.get("primaryWorldToCameraT").is_none());
        assert!(value.get("secondaryWorldToCameraT").is_none());

        let decoded: DualLensCalibration =
            serde_json::from_value(value).expect("deserialize calibration");
        assert_eq!(decoded.coordinate_fingerprint_static, None);
        assert_eq!(decoded.primary_world_to_camera_t, None);
        assert_eq!(decoded.secondary_world_to_camera_t, None);
    }
}
