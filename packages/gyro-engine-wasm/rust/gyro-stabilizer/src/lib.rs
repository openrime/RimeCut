pub mod frame_transform;
pub mod imu_integration;
pub mod pose_track;
pub mod smoothing;
pub mod types;

use media_telemetry_types::ImuSample;
use std::collections::BTreeMap;
use types::{FrameTransform, Quat64, TimeQuat};
use wasm_bindgen::prelude::*;

enum PanoramaRowsTarget {
    Smoothed,
    Recorded(f64),
    FrameCenter,
}

fn readout_duration_us(packed_ms: f64) -> f64 {
    let magnitude = packed_ms.abs();
    (if magnitude >= 10_000.0 {
        magnitude - 10_000.0
    } else {
        magnitude
    }) * 1000.0
}

/// Decoder PTS and optical-flow midpoints are video-local timestamps.
/// Video-relative IMU origins may have either sign. Legacy device-clock inputs
/// retain their existing positive-origin rebasing behavior.
pub fn capture_center_local_us(
    timestamp_us: f64,
    sync_offset_us: i64,
    imu_origin_us: i64,
    video_relative_imu: bool,
) -> f64 {
    let origin = if video_relative_imu {
        imu_origin_us
    } else {
        imu_origin_us.min(0)
    };
    timestamp_us - sync_offset_us as f64 - origin as f64
}

#[wasm_bindgen]
pub struct StabilizerEngine {
    raw_imu: Vec<ImuSample>,
    quaternions: TimeQuat,
    smoothed_quaternions: TimeQuat,
    video_frame_times: Vec<f64>,
    external_stabilization_targets: TimeQuat,
    device_frame_orientations: BTreeMap<i64, DeviceFrameCenter>,
    // 预计算缓存（保留用于 computeOptimalFov 等批量计算）
    stab_data: BTreeMap<i64, FrameTransform>,
    lens: Option<media_telemetry_types::LensProfile>,
    // First source IMU timestamp relative to video zero; local IMU samples are rebased by it.
    time_offset_us: i64,
    video_relative_imu: bool,
    sync_offset_us: i64,
    sync_drift: f64,
    // 渲染参数（set_render_params 设置，get_frame_transform 实时使用）
    render_width: u32,
    render_height: u32,
    render_output_width: u32,
    render_output_height: u32,
    render_fov: f64,
    render_frame_readout_time: f64,
    render_lens_correction: f64,
}

struct DeviceFrameCenter {
    orientation: Quat64,
    sample_us: Option<i64>,
}

#[cfg(test)]
#[test]
fn physical_row_corrections_select_source_line_lookup() {
    let mut engine = StabilizerEngine::from_quaternions(&[0.0, 1.0, 0.0, 0.0, 0.0], 1);
    engine.compute_transforms(30.0, 100.0, 4, 3, 4, 3, 1.0, 10.0, 1.0);
    let rows = [1.0, 0.0, 0.0, 0.0].repeat(3);
    let mut expected = engine.get_frame_transform_from_corrections(&rows, false, None);
    assert_eq!(expected[13], 0.0);
    expected[13] = 4.0;
    assert_eq!(
        engine.get_source_line_frame_transform_from_corrections(&rows),
        expected
    );
    assert!(engine
        .get_source_line_frame_transform_from_corrections(&rows[..8])
        .is_empty());
}

#[cfg(test)]
#[test]
fn covered_offline_transform_uses_the_output_camera_and_requires_full_readout() {
    let poses = [0.0, 1.0, 0.0, 0.0, 0.0, 80_000.0, 1.0, 0.0, 0.0, 0.0];
    let mut engine = StabilizerEngine::from_quaternions(&poses, 2);
    engine.set_lens(3.0, 3.0, 2.2, 1.1, 0.04, 0.0, 0.0, 0.0, 4, 3);
    engine.replace_smoothed_targets(&poses).unwrap();
    engine.compute_transforms(30.0, 80.0, 4, 3, 4, 3, 0.85, 20.0, 1.0);
    for strength in [0.0, 0.5, 1.0] {
        engine.compute_transforms(30.0, 80.0, 4, 3, 4, 3, 0.85, 20.0, strength);
        assert_eq!(
            engine.get_covered_frame_transform(40_000.0),
            engine.get_frame_transform(40_000.0, 0.0)
        );
        assert!(engine.get_covered_frame_transform(5_000.0).is_empty());
    }
}

#[cfg(test)]
#[test]
fn device_frame_transform_uses_one_recorded_target_for_all_rows() {
    let mut engine = StabilizerEngine::from_quaternions(
        &[-10_000.0, 1.0, 0.0, 0.0, 0.0, 40_000.0, 1.0, 0.0, 0.0, 0.0],
        2,
    );
    let (s, c) = 0.1_f64.sin_cos();
    engine.set_stabilization_targets(&[0.0, 1.0, 0.0, 0.0, 0.0, 33_293.0, c, 0.0, s, 0.0], 2);
    engine.compute_transforms(30.0, 100.0, 4, 3, 4, 3, 0.7, 10.0, 1.0);
    let input = [c as f32, 0.0, -s as f32, 0.0].repeat(3);
    let expected = engine.get_frame_transform_from_corrections(&input, false, None);
    let actual = engine.get_device_frame_transform(33_333.0, None);
    assert_eq!(actual.len(), 16 + 3 * 9);
    for (got, want) in actual.iter().zip(&expected) {
        assert!((got - want).abs() < 1e-6);
    }
    assert!(engine.get_device_frame_transform(30_000.0, None).is_empty());

    engine.set_lens(3.0, 3.0, 2.2, 1.1, 0.04, 0.0, 0.0, 0.0, 4, 3);
    for (readout, horizontal, count) in [(0.0, false, 1), (10.0, false, 4), (-10_010.0, true, 5)] {
        engine.compute_transforms(30.0, 100.0, 4, 3, 4, 3, 0.85, readout, 1.0);
        let input = [c as f32, 0.0, -s as f32, 0.0].repeat(count);
        let expected = engine.get_device_frame_transform(33_333.0, None);
        let actual = engine.get_frame_transform_from_corrections(&input, horizontal, Some(true));
        assert_eq!(actual.len(), expected.len());
        assert_eq!(actual[13] as u8 & 2, 2);
        assert!(actual
            .iter()
            .zip(expected)
            .all(|(got, want)| (got - want).abs() < 1e-6));
    }
    engine.lens = None;

    engine.set_device_frame_center_orientations(&[33_293.0, c, 0.0, s, 0.0], 1);
    engine.compute_transforms(30.0, 100.0, 4, 3, 4, 3, 0.7, 0.0, 1.0);
    let expected = engine.get_frame_transform_from_corrections(&[1.0, 0.0, 0.0, 0.0], false, None);
    assert_eq!(engine.get_device_frame_transform(33_333.0, None), expected);
}

#[cfg(test)]
#[test]
fn panoramic_device_replay_does_not_invent_a_missing_target() {
    let (s, c) = 0.35_f64.sin_cos();
    let mut engine = StabilizerEngine::from_quaternions(
        &[0.0, 1.0, 0.0, 0.0, 0.0, 90_000.0, 1.0, 0.0, 0.0, 0.0],
        2,
    );
    engine.set_stabilization_targets(
        &[
            33_100.0, c, 0.0, s, 0.0, 99_900.0, c, 0.0, s, 0.0, 240_000.0, c, 0.0, s, 0.0,
        ],
        3,
    );
    for missing in [0.0, 166_667.0, 273_333.0] {
        assert!(engine
            .get_correction_quaternion(missing, 15.36, 0.0)
            .is_empty());
        assert!(engine
            .get_rolling_shutter_corrections(missing, 15.36, 0, 4, 0.0)
            .is_empty());
    }
    for covered in [33_333.0, 66_667.0] {
        assert_eq!(
            engine.get_correction_quaternion(covered, 15.36, 0.0).len(),
            4
        );
        assert_eq!(
            engine
                .get_rolling_shutter_corrections(covered, 15.36, 0, 4, 0.0)
                .len(),
            16
        );
    }
}

#[cfg(test)]
#[test]
fn fisheye_device_replay_keeps_the_cori_sensor_time_with_rs_enabled() {
    let (s, c) = 0.1_f64.sin_cos();
    let mut engine = StabilizerEngine::from_quaternions(
        &[
            -40_000.0, 1.0, 0.0, 0.0, 0.0, -18_000.0, c, 0.0, s, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0,
        ],
        3,
    );
    engine.set_stabilization_targets(&[0.0, 1.0, 0.0, 0.0, 0.0], 1);
    engine.set_device_frame_center_orientations(&[0.0, -c, 0.0, -s, 0.0], 1);
    engine.set_lens(3.0, 3.0, 2.0, 1.0, 0.0, 0.0, 0.0, 0.0, 4, 3);
    engine.compute_transforms(30.0, 100.0, 4, 3, 4, 3, 0.7, 0.0, 1.0);
    let rs_off = engine.get_device_frame_transform(0.0, None);
    engine.compute_transforms(30.0, 100.0, 4, 3, 4, 3, 0.7, 20.0, 1.0);
    let inferred = engine.get_device_frame_transform(0.0, None);
    assert_eq!(
        inferred,
        engine.get_device_frame_transform(0.0, Some(-18_000.0))
    );
    assert_eq!(inferred[13], 2.0);
    assert_eq!(inferred.len(), 16 + 4 * 9);
    assert_eq!(inferred[16..25], rs_off[16..25]);
    assert_eq!(inferred[16..25], inferred[34..43]);
    assert_ne!(inferred[25..34], inferred[43..52]);
}

#[wasm_bindgen]
impl StabilizerEngine {
    /// From raw IMU data (GoPro, Sony, etc.)
    /// layout: [timestamp_us, gx, gy, gz, ax, ay, az] × N
    #[wasm_bindgen(constructor)]
    pub fn new(imu_data: &[f64], sample_count: usize) -> StabilizerEngine {
        let mut raw_imu = Vec::with_capacity(sample_count);
        let base_ts = if sample_count > 0 {
            imu_data[0] as i64
        } else {
            0
        };

        for i in 0..sample_count {
            let offset = i * 7;
            raw_imu.push(ImuSample {
                timestamp_us: imu_data[offset] as i64 - base_ts,
                gyro: [
                    imu_data[offset + 1],
                    imu_data[offset + 2],
                    imu_data[offset + 3],
                ],
                accel: [
                    imu_data[offset + 4],
                    imu_data[offset + 5],
                    imu_data[offset + 6],
                ],
            });
        }

        StabilizerEngine {
            raw_imu,
            quaternions: BTreeMap::new(),
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: base_ts,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        }
    }

    /// From pre-computed quaternions (DJI, XTRA, etc.)
    /// layout: [timestamp_us, w, x, y, z] × N
    #[wasm_bindgen(js_name = fromQuaternions)]
    pub fn from_quaternions(quat_data: &[f64], sample_count: usize) -> StabilizerEngine {
        let mut raw_quats = TimeQuat::new();
        for i in 0..sample_count {
            let offset = i * 5;
            let ts = quat_data[offset] as i64;
            let q = nalgebra::UnitQuaternion::from_quaternion(nalgebra::Quaternion::new(
                quat_data[offset + 1],
                quat_data[offset + 2],
                quat_data[offset + 3],
                quat_data[offset + 4],
            ));
            raw_quats.insert(ts, q);
        }

        // 不做时间戳归零——匹配 gyroflow：四元数保持原始时间戳，
        // 视频帧时间戳从 0 开始，两者在同一坐标系中查找。
        StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions: raw_quats,
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        }
    }

    /// Apply externally computed target poses without re-fusing or re-smoothing them.
    /// Layout: [timestamp_us, w, x, y, z] × N, in the source video timebase.
    #[wasm_bindgen(js_name = setStabilizationTargets)]
    pub fn set_stabilization_targets(&mut self, target_data: &[f64], sample_count: usize) {
        let sample_count = sample_count.min(target_data.len() / 5);
        let mut targets = TimeQuat::new();
        for sample in target_data[..sample_count * 5].chunks_exact(5) {
            let target = nalgebra::UnitQuaternion::from_quaternion(nalgebra::Quaternion::new(
                sample[1], sample[2], sample[3], sample[4],
            ));
            targets.insert(sample[0] as i64, target);
        }
        self.smoothed_quaternions.clear();
        self.stab_data.clear();
        self.external_stabilization_targets = targets;
        if self.external_stabilization_targets.is_empty() {
            return;
        }
        for (&timestamp_us, current) in &self.quaternions {
            let target = frame_transform::interpolate_quat(
                &self.external_stabilization_targets,
                timestamp_us as f64,
            );
            self.smoothed_quaternions
                .insert(timestamp_us, target.inverse() * current);
        }
    }

    /// Optional device frame-center samples, keyed by the same frame time as TarQ.
    #[wasm_bindgen(js_name = setDeviceFrameCenterOrientations)]
    pub fn set_device_frame_center_orientations(&mut self, data: &[f64], sample_count: usize) {
        self.device_frame_orientations = data
            .chunks_exact(5)
            .take(sample_count)
            .map(|row| {
                let frame_us = row[0] as i64;
                let orientation = Quat64::from_quaternion(nalgebra::Quaternion::new(
                    row[1], row[2], row[3], row[4],
                ));
                // The writer stores the closest CurQ as CORI. Its key remains FTim,
                // so recover its sensor time from the high-rate track.
                let previous = self
                    .external_stabilization_targets
                    .range(..frame_us)
                    .next_back();
                let next = self
                    .external_stabilization_targets
                    .range((
                        std::ops::Bound::Excluded(frame_us),
                        std::ops::Bound::Unbounded,
                    ))
                    .next();
                let interval = previous
                    .map(|(&ts, _)| frame_us.saturating_sub(ts))
                    .or_else(|| next.map(|(&ts, _)| ts.saturating_sub(frame_us)))
                    .unwrap_or(33_333);
                let midpoint = frame_us.saturating_sub(interval / 2);
                let sample_us = self
                    .quaternions
                    .range(frame_us.saturating_sub(interval.saturating_add(1_000))..=frame_us)
                    .filter(|(_, q)| orientation.coords.dot(&q.coords).abs() >= 1.0 - 1e-12)
                    .min_by_key(|(ts, _)| ts.abs_diff(midpoint))
                    .map(|(&ts, _)| ts);
                (
                    frame_us,
                    DeviceFrameCenter {
                        orientation,
                        sample_us,
                    },
                )
            })
            .collect();
    }

    #[wasm_bindgen(js_name = setRawImu)]
    pub fn set_raw_imu(&mut self, imu_data: &[f64], sample_count: usize) {
        let sample_count = sample_count.min(imu_data.len() / 7);
        self.raw_imu.clear();
        self.raw_imu.reserve(sample_count);
        for sample in imu_data[..sample_count * 7].chunks_exact(7) {
            self.raw_imu.push(ImuSample {
                // Quaternion engines keep source timestamps in the video timebase,
                // so attached raw IMU must keep its original timestamps too.
                timestamp_us: sample[0] as i64,
                gyro: [sample[1], sample[2], sample[3]],
                accel: [sample[4], sample[5], sample[6]],
            });
        }
    }

    pub fn set_lens(
        &mut self,
        fx: f64,
        fy: f64,
        cx: f64,
        cy: f64,
        k1: f64,
        k2: f64,
        k3: f64,
        k4: f64,
        calib_w: u32,
        calib_h: u32,
    ) {
        self.lens = Some(media_telemetry_types::LensProfile {
            camera_matrix: [fx, fy, cx, cy],
            distortion_coeffs: vec![k1, k2, k3, k4],
            calib_width: calib_w,
            calib_height: calib_h,
        });
    }

    /// Active calibration in set_lens order for providers consuming the same camera geometry.
    #[wasm_bindgen(js_name = lensCalibration)]
    pub fn lens_calibration(&self) -> Vec<f64> {
        let Some(lens) = &self.lens else {
            return Vec::new();
        };
        let mut data = lens.camera_matrix.to_vec();
        data.extend_from_slice(&lens.distortion_coeffs);
        data.extend([lens.calib_width as f64, lens.calib_height as f64]);
        data
    }

    #[wasm_bindgen(js_name = motionClockScale)]
    pub fn motion_clock_scale(&self) -> f64 {
        1.0 - self.effective_sync_drift()
    }

    /// Recorded presentation times in source-video microseconds, independent of the RS toggle.
    #[wasm_bindgen(js_name = setVideoFrameTimes)]
    pub fn set_video_frame_times(&mut self, times: &[f64]) {
        self.video_frame_times.clear();
        if times.iter().all(|time| time.is_finite())
            && times.windows(2).all(|pair| pair[0] < pair[1])
        {
            self.video_frame_times.extend_from_slice(times);
        }
    }

    pub fn set_sync_offset(&mut self, offset_ms: f64) {
        self.sync_offset_us = (offset_ms * 1000.0) as i64;
    }

    /// Positive drift means the residual delay increases along the source video.
    pub fn set_sync_drift_ppm(&mut self, drift_ppm: f64) {
        self.sync_drift = if (-20_000.0..=20_000.0).contains(&drift_ppm) {
            drift_ppm * 1e-6
        } else {
            0.0
        };
    }

    /// The format adapter declares that raw IMU timestamps already share the video clock.
    /// This changes only query-time rebasing; samples and the user sync offset stay intact.
    #[wasm_bindgen(js_name = setImuTimestampsVideoRelative)]
    pub fn set_imu_timestamps_video_relative(&mut self, video_relative: bool) {
        self.video_relative_imu = video_relative;
    }

    #[wasm_bindgen(js_name = getTimeOffsetUs)]
    pub fn get_time_offset_us(&self) -> f64 {
        self.time_offset_us as f64
    }

    fn effective_sync_drift(&self) -> f64 {
        if self.external_stabilization_targets.is_empty() {
            self.sync_drift
        } else {
            0.0
        }
    }

    fn motion_time_us(&self, source_us: f64) -> f64 {
        capture_center_local_us(
            source_us,
            self.sync_offset_us,
            self.time_offset_us,
            self.video_relative_imu,
        ) - source_us * self.effective_sync_drift()
    }

    fn motion_readout_us(&self, packed_ms: f64) -> f64 {
        readout_duration_us(packed_ms) * (1.0 - self.effective_sync_drift())
    }

    /// Integrate using the Public gyro-only method.
    pub fn integrate(&mut self, method: u8, _gravity_assist: bool) -> Result<(), String> {
        if method != 1 {
            return Err(format!("Unsupported Public gyro fusion method {method}"));
        }
        if !self.external_stabilization_targets.is_empty() || self.raw_imu.is_empty() {
            return Ok(());
        }
        let motion = imu_integration::prefilter::prefilter_motion(&self.raw_imu);
        self.replace_source_orientations(imu_integration::simple_gyro::integrate_simple_gyro(
            &motion,
        ));
        Ok(())
    }

    /// Install provider-fused source poses for a raw IMU session.
    /// Records are [timestamp_us, w, x, y, z] on the same rebased clock as the raw IMU.
    #[wasm_bindgen(js_name = replaceFusedOrientations)]
    pub fn replace_fused_orientations(&mut self, data: &[f64]) -> Result<(), String> {
        if self.raw_imu.is_empty() || !self.external_stabilization_targets.is_empty() {
            return Err("Fused orientations require a raw IMU session".into());
        }
        let track = pose_track::unpack(data)?;
        self.replace_source_orientations(track);
        Ok(())
    }

    #[wasm_bindgen(js_name = fusedOrientations)]
    pub fn fused_orientations(&self) -> Vec<f64> {
        pose_track::pack(&self.quaternions)
    }

    #[wasm_bindgen(js_name = replaceSmoothedTargets)]
    pub fn replace_smoothed_targets(&mut self, data: &[f64]) -> Result<(), String> {
        if !self.external_stabilization_targets.is_empty() {
            return Err("Cannot replace recorded device targets".into());
        }
        let targets = pose_track::unpack(data)?;
        if !targets.keys().eq(self.quaternions.keys()) {
            return Err("Target timestamps must match fused orientations".into());
        }
        self.install_smoothed_targets(targets);
        Ok(())
    }

    fn replace_source_orientations(&mut self, track: TimeQuat) {
        self.quaternions = track;
        self.smoothed_quaternions.clear();
        self.stab_data.clear();
    }

    pub fn smooth(&mut self, method: u8, params: &[f64]) -> Result<(), String> {
        if !matches!(method, 3 | 10) {
            return Err(format!("Unsupported Public smoothing method {method}"));
        }
        if !self.external_stabilization_targets.is_empty() {
            return Ok(());
        }
        let smoothed_abs = if method == 10 {
            let fps = params.get(1).copied().unwrap_or(30.0);
            let strength = params.first().copied().unwrap_or(1.0);
            let readout = params.get(3).copied().unwrap_or(0.0);
            let center_fraction = params.get(4).copied().unwrap_or(-0.5);
            if !fps.is_finite()
                || !(0.01..=1000.0).contains(&fps)
                || !strength.is_finite()
                || !readout.is_finite()
                || !matches!(center_fraction, -0.5 | 0.0 | 0.5)
            {
                return Err("Invalid frame IIR timing or strength".into());
            }
            let period = 1e6 / fps * self.motion_clock_scale();
            let center_shift_us = center_fraction * self.motion_readout_us(readout);
            let origin = self.motion_time_us(0.0) + center_shift_us;
            let centers = self
                .video_frame_times
                .iter()
                .map(|&pts| (self.motion_time_us(pts) + center_shift_us).round() as i64)
                .collect::<Vec<_>>();
            smoothing::frame_iir::targets(
                &self.quaternions,
                &centers,
                period,
                origin,
                strength.clamp(0.0, 1.0),
                params.get(2) == Some(&1.0),
            )
        } else {
            smoothing::fixed::smooth_fixed(
                &self.quaternions,
                params.first().copied().unwrap_or_default(),
                params.get(1).copied().unwrap_or_default(),
                params.get(2).copied().unwrap_or_default(),
            )
        };
        self.install_smoothed_targets(smoothed_abs);
        Ok(())
    }

    fn install_smoothed_targets(&mut self, mut smoothed_abs: TimeQuat) {
        for (ts, sq) in smoothed_abs.iter_mut() {
            if let Some(q) = self.quaternions.get(ts) {
                *sq = sq.inverse() * (*q);
            }
        }
        self.smoothed_quaternions = smoothed_abs;
        self.stab_data.clear();
    }

    /// 从 lens 标定推算对角 FOV (度)，用于 smoothing 的 FOV_REFERENCE 缩放。
    /// 公式: 2 * atan(diag_px / (2 * fx))，按标定分辨率计算。
    /// 无 lens 时返回 0，smoothing 端会回退为 fov_ratio = 1.0。
    #[wasm_bindgen(js_name = cameraDiagonalFovDeg)]
    pub fn camera_diagonal_fov_deg(&self) -> f64 {
        let l = match &self.lens {
            Some(l) if l.calib_width > 0 && l.calib_height > 0 => l,
            _ => return 0.0,
        };
        let fx = l.camera_matrix[0];
        if fx <= 0.0 {
            return 0.0;
        }
        let w = l.calib_width as f64;
        let h = l.calib_height as f64;
        let diag = (w * w + h * h).sqrt();
        2.0 * (diag / (2.0 * fx)).atan() * 180.0 / std::f64::consts::PI
    }

    /// 保存渲染参数。对齐 gyroflow：不预计算帧变换表，
    /// 由 get_frame_transform 在渲染时按精确时间戳实时计算。
    pub fn compute_transforms(
        &mut self,
        _fps: f64,
        _duration_ms: f64,
        width: u32,
        height: u32,
        output_width: u32,
        output_height: u32,
        fov: f64,
        frame_readout_time: f64,
        lens_correction_amount: f64,
    ) {
        self.render_width = width;
        self.render_height = height;
        self.render_output_width = output_width;
        self.render_output_height = output_height;
        self.render_fov = fov;
        self.render_frame_readout_time = frame_readout_time;
        self.render_lens_correction = lens_correction_amount;
        self.stab_data.clear();
    }

    /// 计算让所有帧都没有黑边的最小 fov 值。
    /// 原理：对每帧的 correction quaternion 取最大旋转角度，
    /// 换算成需要多少 zoom 才能让角落不超出画面。
    /// 返回值 >= 1.0，可直接传给 compute_transforms 的 fov 参数。
    #[wasm_bindgen(js_name = computeOptimalFov)]
    pub fn compute_optimal_fov(&self) -> f64 {
        if self.smoothed_quaternions.is_empty() || self.quaternions.is_empty() {
            return 1.0;
        }

        let (fx, _fy, cx, cy) = if let Some(l) = &self.lens {
            (
                l.camera_matrix[0],
                l.camera_matrix[1],
                l.camera_matrix[2],
                l.camera_matrix[3],
            )
        } else {
            return 1.0;
        };
        if fx <= 0.0 {
            return 1.0;
        }

        // 对每个四元数时间戳，计算 smoothed_abs 和 orig 的角度差
        let mut max_angle: f64 = 0.0;
        for (_ts, correction) in &self.smoothed_quaternions {
            // correction angle is the absolute rotation between source and target.
            let angle = correction.angle(); // 弧度
            max_angle = max_angle.max(angle);
        }

        // 最大角度对应的像素偏移 = fx * tan(angle)
        // 需要的 fov = 1 + 2 * tan(angle) * fx / min(cx, cy) / 2
        // 简化：fov = 1 / (1 - tan(angle) * fx / min(cx, cy))
        let tan_a = max_angle.tan();
        let shift_ratio_x = tan_a * fx / cx;
        let shift_ratio_y = tan_a * fx / cy;
        let shift_ratio = shift_ratio_x.max(shift_ratio_y);

        // 加 5% 余量
        let fov = 1.0 / (1.0 - shift_ratio.min(0.5)) * 1.05;
        fov.max(1.0).min(3.0) // 限制在合理范围
    }

    /// 对齐 gyroflow at_timestamp：按精确时间戳实时计算帧变换，不使用预计算表。
    pub fn get_frame_transform(&self, timestamp_us: f64, _exposure_time_ms: f64) -> Vec<f32> {
        self.frame_transform_at(timestamp_us, false, None)
    }

    /// Use the ordinary offline output camera and reject incomplete source-line coverage.
    #[wasm_bindgen(js_name = getCoveredFrameTransform)]
    pub fn get_covered_frame_transform(&self, timestamp_us: f64) -> Vec<f32> {
        let end = self.motion_time_us(timestamp_us);
        let span = self.motion_readout_us(self.render_frame_readout_time);
        if self
            .quaternions
            .first_key_value()
            .is_none_or(|(&t, _)| t as f64 > end - span)
            || self
                .quaternions
                .last_key_value()
                .is_none_or(|(&t, _)| (t as f64) < end)
        {
            return Vec::new();
        }
        self.get_frame_transform(timestamp_us, 0.0)
    }

    /// Source PTS selects TarQ. An explicit center is on the CurQ timebase.
    #[wasm_bindgen(js_name = getDeviceFrameTransform)]
    pub fn get_device_frame_transform(
        &self,
        source_pts_us: f64,
        center_us: Option<f64>,
    ) -> Vec<f32> {
        self.frame_transform_at(source_pts_us, true, center_us)
    }

    /// A recorded target key and the capture centre are independent timestamps.
    #[wasm_bindgen(js_name = getDeviceFrameTransformAtCaptureCenter)]
    pub fn get_device_frame_transform_at_capture_center(
        &self,
        target_time_us: f64,
        capture_center_us: f64,
    ) -> Vec<f32> {
        let center = self.motion_time_us(capture_center_us);
        self.frame_transform_at(target_time_us, true, Some(center))
    }

    fn frame_transform_at(
        &self,
        timestamp_us: f64,
        device: bool,
        center_us: Option<f64>,
    ) -> Vec<f32> {
        if self.smoothed_quaternions.is_empty() || self.render_width == 0 {
            return Vec::new();
        }

        let width = self.render_width;
        let height = self.render_height;

        let (fx, fy, cx, cy, k) = if let Some(l) = &self.lens {
            let scale_x = width as f64 / l.calib_width as f64;
            let scale_y = height as f64 / l.calib_height as f64;
            (
                l.camera_matrix[0] * scale_x,
                l.camera_matrix[1] * scale_y,
                l.camera_matrix[2] * scale_x,
                l.camera_matrix[3] * scale_y,
                [
                    l.distortion_coeffs.get(0).copied().unwrap_or(0.0),
                    l.distortion_coeffs.get(1).copied().unwrap_or(0.0),
                    l.distortion_coeffs.get(2).copied().unwrap_or(0.0),
                    l.distortion_coeffs.get(3).copied().unwrap_or(0.0),
                ],
            )
        } else {
            let f = width as f64 * 0.8;
            (f, f, width as f64 / 2.0, height as f64 / 2.0, [0.0; 4])
        };

        let imu_ts = self.motion_time_us(timestamp_us);
        let device_pose = if device {
            let Some((frame_time, target)) = self.recorded_target_at(timestamp_us) else {
                return Vec::new();
            };
            let readout_us = readout_duration_us(self.render_frame_readout_time);
            let time_shift_us = imu_ts - timestamp_us;
            let frame_center = self.device_frame_orientations.get(&frame_time);
            let center = center_us.unwrap_or_else(|| {
                let unshifted = frame_center
                    .and_then(|pose| pose.sample_us)
                    .map(|ts| ts as f64)
                    .unwrap_or(frame_time as f64 - readout_us * 0.5);
                unshifted + time_shift_us
            });
            if !center.is_finite() {
                return Vec::new();
            }
            if readout_us > 0.0
                && (self
                    .quaternions
                    .first_key_value()
                    .is_none_or(|(&first, _)| first as f64 > center - readout_us * 0.5)
                    || self
                        .quaternions
                        .last_key_value()
                        .is_none_or(|(&last, _)| (last as f64) < center + readout_us * 0.5))
            {
                return Vec::new();
            }
            Some(frame_transform::DeviceFramePose {
                target,
                center_us: center,
                current_at_center: if center_us.is_none() && time_shift_us == 0.0 {
                    frame_center.map(|pose| pose.orientation)
                } else {
                    None
                },
                // An equidistant K4 lens remains fisheye with zero coefficients.
                preserve_fisheye: self.lens.is_some(),
            })
        } else {
            None
        };
        let packed_ms = self.render_frame_readout_time;
        let drift = self.effective_sync_drift();
        let packed_motion_ms =
            (packed_ms.abs() - readout_duration_us(packed_ms) * 0.001 * drift).copysign(packed_ms);
        let tf = frame_transform::compute_frame_transform(
            imu_ts as i64,
            &self.quaternions,
            &self.smoothed_quaternions,
            width,
            height,
            self.render_output_width,
            self.render_output_height,
            (fx, fy),
            (cx, cy),
            k,
            self.render_fov,
            packed_motion_ms,
            self.render_lens_correction,
            device_pose,
        );

        let kp = &tf.kernel_params;
        let mut result = Vec::with_capacity(16 + tf.matrices.len() * 9);
        result.push(kp.width as f32);
        result.push(kp.height as f32);
        result.push(kp.output_width as f32);
        result.push(kp.output_height as f32);
        result.push(kp.f[0]);
        result.push(kp.f[1]);
        result.push(kp.c[0]);
        result.push(kp.c[1]);
        result.push(kp.k[0]);
        result.push(kp.k[1]);
        result.push(kp.k[2]);
        result.push(kp.k[3]);
        result.push(kp.fov);
        // Bit 2 selects source-line RS for the rectilinear offline path.
        result.push(
            kp.r_limit
                + if !device && kp.matrix_count > 1 {
                    4.0
                } else {
                    0.0
                },
        );
        result.push(kp.lens_correction);
        result.push(kp.matrix_count as f32);
        for m in &tf.matrices {
            result.extend_from_slice(m);
        }
        result
    }

    /// One rectilinear correction per physical sensor row, in top-to-bottom row order.
    #[wasm_bindgen(js_name = getSourceLineFrameTransformFromCorrections)]
    pub fn get_source_line_frame_transform_from_corrections(
        &self,
        corrections: &[f32],
    ) -> Vec<f32> {
        if self.render_height < 2 || corrections.len() != self.render_height as usize * 4 {
            return Vec::new();
        }
        self.pack_frame_corrections(corrections, false, false, true)
    }

    /// Build a frame transform from provider-generated correction quaternions.
    /// The render/lens parameters come from `compute_transforms` and `set_lens`.
    /// Fisheye payloads have a center correction followed by one per source line when RS is active.
    #[wasm_bindgen(js_name = getFrameTransformFromCorrections)]
    pub fn get_frame_transform_from_corrections(
        &self,
        corrections: &[f32],
        horizontal: bool,
        preserve_fisheye: Option<bool>,
    ) -> Vec<f32> {
        self.pack_frame_corrections(
            corrections,
            horizontal,
            preserve_fisheye.unwrap_or(false),
            false,
        )
    }

    fn pack_frame_corrections(
        &self,
        corrections: &[f32],
        horizontal: bool,
        preserve_fisheye: bool,
        source_line_rs: bool,
    ) -> Vec<f32> {
        if self.render_width == 0 || corrections.len() < 4 {
            return Vec::new();
        }

        let lines = if horizontal {
            self.render_width
        } else {
            self.render_height
        } as usize;
        if preserve_fisheye
            && (self.lens.is_none()
                || (corrections.len() != 4 && corrections.len() != 4 * (lines + 1)))
        {
            return Vec::new();
        }

        let (fx, fy, cx, cy, distortion) = if let Some(lens) = &self.lens {
            let scale_x = self.render_width as f64 / lens.calib_width as f64;
            let scale_y = self.render_height as f64 / lens.calib_height as f64;
            (
                lens.camera_matrix[0] * scale_x,
                lens.camera_matrix[1] * scale_y,
                lens.camera_matrix[2] * scale_x,
                lens.camera_matrix[3] * scale_y,
                [
                    lens.distortion_coeffs.first().copied().unwrap_or(0.0),
                    lens.distortion_coeffs.get(1).copied().unwrap_or(0.0),
                    lens.distortion_coeffs.get(2).copied().unwrap_or(0.0),
                    lens.distortion_coeffs.get(3).copied().unwrap_or(0.0),
                ],
            )
        } else {
            let focal = self.render_width as f64 * 0.8;
            (
                focal,
                focal,
                self.render_width as f64 / 2.0,
                self.render_height as f64 / 2.0,
                [0.0; 4],
            )
        };

        let rotations = corrections
            .chunks_exact(4)
            .map(|value| {
                nalgebra::UnitQuaternion::new_normalize(nalgebra::Quaternion::new(
                    value[0] as f64,
                    value[1] as f64,
                    value[2] as f64,
                    value[3] as f64,
                ))
            })
            .collect::<Vec<_>>();
        let transform = frame_transform::compute_frame_transform_from_corrections(
            &rotations,
            self.render_width,
            self.render_height,
            self.render_output_width,
            self.render_output_height,
            (fx, fy),
            (cx, cy),
            distortion,
            self.render_fov,
            self.render_lens_correction,
            horizontal,
            preserve_fisheye,
        );
        let params = &transform.kernel_params;
        let mut result = Vec::with_capacity(16 + transform.matrices.len() * 9);
        result.extend([
            params.width as f32,
            params.height as f32,
            params.output_width as f32,
            params.output_height as f32,
            params.f[0],
            params.f[1],
            params.c[0],
            params.c[1],
            params.k[0],
            params.k[1],
            params.k[2],
            params.k[3],
            params.fov,
            params.r_limit + if source_line_rs { 4.0 } else { 0.0 },
            params.lens_correction,
            params.matrix_count as f32,
        ]);
        for matrix in transform.matrices {
            result.extend_from_slice(&matrix);
        }
        result
    }

    pub fn quaternion_count(&self) -> usize {
        self.quaternions.len()
    }

    /// Camera-to-reference orientation at the same exposure centre used by correction reads.
    #[wasm_bindgen(js_name = getSourceOrientation)]
    pub fn get_source_orientation(&self, timestamp_us: f64, readout_time_ms: f64) -> Vec<f64> {
        if self.quaternions.is_empty() || !timestamp_us.is_finite() || !readout_time_ms.is_finite()
        {
            return Vec::new();
        }
        let end_ts = self.motion_time_us(timestamp_us);
        let q = frame_transform::interpolate_quat(
            &self.quaternions,
            end_ts - self.motion_readout_us(readout_time_ms) * 0.5,
        );
        vec![q.w, q.i, q.j, q.k]
    }

    /// Get the correction quaternion for a given timestamp (panoramic mode).
    /// Returns [w, x, y, z] for composing with panorama shader rotation.
    /// Requires smooth() to have been called first.
    ///
    /// `smooth()` stores `smoothed^-1 * orig`; the panorama shader inverts it
    /// to map output directions from the target pose into the source camera.
    pub fn get_correction_quaternion(
        &self,
        timestamp_us: f64,
        readout_time_ms: f64,
        _exposure_time_ms: f64,
    ) -> Vec<f32> {
        self.panorama_correction_at(timestamp_us, readout_time_ms, None)
    }

    #[wasm_bindgen(js_name = getDevicePanoramaCorrection)]
    pub fn get_device_panorama_correction(
        &self,
        target_time_us: f64,
        timestamp_us: f64,
        readout_time_ms: f64,
    ) -> Vec<f32> {
        self.panorama_correction_at(timestamp_us, readout_time_ms, Some(target_time_us))
    }

    fn panorama_correction_at(
        &self,
        timestamp_us: f64,
        readout_time_ms: f64,
        target_time_us: Option<f64>,
    ) -> Vec<f32> {
        if !self.has_panorama_target_coverage(target_time_us.unwrap_or(timestamp_us)) {
            return Vec::new();
        }
        if self.smoothed_quaternions.is_empty() {
            return vec![1.0, 0.0, 0.0, 0.0];
        }

        let end_ts = self.motion_time_us(timestamp_us);
        let center_ts = end_ts - self.motion_readout_us(readout_time_ms) * 0.5;
        let correction = self.panorama_center_correction(target_time_us, center_ts);

        vec![
            correction.w as f32,
            correction.i as f32,
            correction.j as f32,
            correction.k as f32,
        ]
    }

    /// Return source-row corrections from the smoothed frame pose to each raw row pose.
    /// Gyroflow order: 0 top→bottom, 1 bottom→top, 2 left→right, 3 right→left.
    pub fn get_rolling_shutter_corrections(
        &self,
        timestamp_us: f64,
        readout_time_ms: f64,
        direction: u8,
        sample_count: u32,
        _exposure_time_ms: f64,
    ) -> Vec<f32> {
        self.rolling_shutter_corrections(
            timestamp_us,
            readout_time_ms,
            direction,
            sample_count,
            PanoramaRowsTarget::Smoothed,
        )
    }

    #[wasm_bindgen(js_name = getDevicePanoramaRows)]
    pub fn get_device_panorama_rows(
        &self,
        target_time_us: f64,
        row_end_us: f64,
        readout_time_ms: f64,
        direction: u8,
        sample_count: u32,
    ) -> Vec<f32> {
        self.rolling_shutter_corrections(
            row_end_us,
            readout_time_ms,
            direction,
            sample_count,
            PanoramaRowsTarget::Recorded(target_time_us),
        )
    }

    /// Return source-row corrections from the raw frame-centre pose to each row pose.
    /// This removes rolling shutter without applying temporal stabilization.
    pub fn get_rolling_shutter_corrections_to_frame_center(
        &self,
        timestamp_us: f64,
        readout_time_ms: f64,
        direction: u8,
        sample_count: u32,
        _exposure_time_ms: f64,
    ) -> Vec<f32> {
        self.rolling_shutter_corrections(
            timestamp_us,
            readout_time_ms,
            direction,
            sample_count,
            PanoramaRowsTarget::FrameCenter,
        )
    }

    fn rolling_shutter_corrections(
        &self,
        timestamp_us: f64,
        readout_time_ms: f64,
        direction: u8,
        sample_count: u32,
        target: PanoramaRowsTarget,
    ) -> Vec<f32> {
        let readout_us = self.motion_readout_us(readout_time_ms);
        if self.quaternions.is_empty()
            || self.smoothed_quaternions.is_empty()
            || readout_us <= 0.0
            || match target {
                PanoramaRowsTarget::Smoothed => !self.has_panorama_target_coverage(timestamp_us),
                PanoramaRowsTarget::Recorded(key) => !self.has_panorama_target_coverage(key),
                PanoramaRowsTarget::FrameCenter => false,
            }
        {
            return Vec::new();
        }

        let count = sample_count.clamp(2, 128) as usize;
        let reverse = direction % 2 == 1;
        let end_ts = self.motion_time_us(timestamp_us);
        let start_ts = end_ts - readout_us;
        let center_ts = end_ts - readout_us * 0.5;
        let raw_center = frame_transform::interpolate_quat(&self.quaternions, center_ts);
        let target = match target {
            PanoramaRowsTarget::Smoothed => self.panorama_center_correction(None, center_ts),
            PanoramaRowsTarget::Recorded(key) => {
                self.panorama_center_correction(Some(key), center_ts)
            }
            PanoramaRowsTarget::FrameCenter => nalgebra::UnitQuaternion::identity(),
        };
        let raw_center_inverse = raw_center.inverse();

        let mut output = Vec::with_capacity(count * 4);
        for visual_index in 0..count {
            let readout_index = if reverse {
                count - 1 - visual_index
            } else {
                visual_index
            };
            let alpha = readout_index as f64 / (count - 1) as f64;
            let row_ts = start_ts + readout_us * alpha;
            let raw_row = frame_transform::interpolate_quat(&self.quaternions, row_ts);
            let correction = target * raw_center_inverse * raw_row;
            output.extend([
                correction.w as f32,
                correction.i as f32,
                correction.j as f32,
                correction.k as f32,
            ]);
        }
        output
    }

    fn panorama_center_correction(&self, target_time_us: Option<f64>, center_ts: f64) -> Quat64 {
        let Some(target_time_us) = target_time_us else {
            return frame_transform::interpolate_quat(&self.smoothed_quaternions, center_ts);
        };
        let target = self.recorded_target_at(target_time_us).map_or_else(
            || {
                frame_transform::interpolate_quat(
                    &self.external_stabilization_targets,
                    target_time_us,
                )
            },
            |(_, target)| target,
        );
        let current = frame_transform::interpolate_quat(&self.quaternions, center_ts);
        target.inverse() * current
    }

    fn recorded_target_at(&self, timestamp_us: f64) -> Option<(i64, Quat64)> {
        if !timestamp_us.is_finite() {
            return None;
        }
        let pts = timestamp_us.round() as i64;
        let targets = &self.external_stabilization_targets;
        targets
            .range(..=pts)
            .next_back()
            .into_iter()
            .chain(targets.range(pts..).next())
            .min_by_key(|(time, _)| time.abs_diff(pts))
            .filter(|(time, _)| time.abs_diff(pts) <= 1000)
            .map(|(&time, &target)| (time, target))
    }

    fn has_panorama_target_coverage(&self, timestamp_us: f64) -> bool {
        let targets = &self.external_stabilization_targets;
        if targets.is_empty() || self.recorded_target_at(timestamp_us).is_some() {
            return true;
        }
        if !timestamp_us.is_finite() {
            return false;
        }
        let pts = timestamp_us.round() as i64;
        // Keep interpolation across an isolated missing target at 30 fps. A
        // wider hole or a frame outside the recorded range has no device pose.
        targets
            .range(..pts)
            .next_back()
            .zip(targets.range(pts..).next())
            .is_some_and(|((left, _), (right, _))| right.abs_diff(*left) <= 75_000)
    }

    fn duration_ms(&self) -> f64 {
        if !self.quaternions.is_empty() {
            let first = *self.quaternions.keys().next().unwrap();
            let last = *self.quaternions.keys().next_back().unwrap();
            (last - first) as f64 / 1000.0
        } else if self.raw_imu.len() > 1 {
            (self.raw_imu.last().unwrap().timestamp_us - self.raw_imu.first().unwrap().timestamp_us)
                as f64
                / 1000.0
        } else {
            0.0
        }
    }

    /// 诊断：返回引擎内部状态摘要，用于对比 gyroflow 处理结果。
    #[wasm_bindgen(js_name = debugDump)]
    pub fn debug_dump(&self) -> String {
        let q_count = self.quaternions.len();
        let sq_count = self.smoothed_quaternions.len();
        let stab_count = self.stab_data.len();

        let q_range = if q_count > 0 {
            let first = *self.quaternions.keys().next().unwrap();
            let last = *self.quaternions.keys().next_back().unwrap();
            format!(
                "[{}..{}] us, duration={:.1} ms",
                first,
                last,
                (last - first) as f64 / 1000.0
            )
        } else {
            "empty".into()
        };

        let lens_info = if let Some(l) = &self.lens {
            format!(
                "fx={:.2} fy={:.2} cx={:.2} cy={:.2} k=[{:.6},{:.6},{:.6},{:.6}] calib={}x{}",
                l.camera_matrix[0],
                l.camera_matrix[1],
                l.camera_matrix[2],
                l.camera_matrix[3],
                l.distortion_coeffs.get(0).unwrap_or(&0.0),
                l.distortion_coeffs.get(1).unwrap_or(&0.0),
                l.distortion_coeffs.get(2).unwrap_or(&0.0),
                l.distortion_coeffs.get(3).unwrap_or(&0.0),
                l.calib_width,
                l.calib_height
            )
        } else {
            "*** NONE ***".into()
        };

        // ===== 核心：smooth 前后四元数 (w,x,y,z) 直接输出 =====
        // smoothed_quaternions stores correction = smoothed_abs^-1 * orig.
        // Therefore smoothed_abs = orig * correction^-1.
        let q_keys: Vec<i64> = self.quaternions.keys().copied().collect();
        let sample_step = (q_keys.len() / 30).max(1);
        let mut comparison = String::new();
        comparison.push_str("  ts_ms       | orig (w,x,y,z)                                   | smoothed_abs (w,x,y,z)                           | angle°\n");
        comparison.push_str("  ------------|--------------------------------------------------|--------------------------------------------------|--------\n");
        for i in 0..30 {
            let idx = i * sample_step;
            if let Some(&ts) = q_keys.get(idx) {
                let orig = self.quaternions[&ts];
                if let Some(correction) = self.smoothed_quaternions.get(&ts) {
                    let smoothed_abs = orig * correction.inverse();
                    let dot = (orig.w * smoothed_abs.w
                        + orig.i * smoothed_abs.i
                        + orig.j * smoothed_abs.j
                        + orig.k * smoothed_abs.k)
                        .abs()
                        .min(1.0);
                    let angle_deg = 2.0 * dot.acos() * (180.0 / std::f64::consts::PI);
                    comparison.push_str(&format!(
                        "  {:>10.1} | ({:>+.8},{:>+.8},{:>+.8},{:>+.8}) | ({:>+.8},{:>+.8},{:>+.8},{:>+.8}) | {:>5.2}°\n",
                        ts as f64 / 1000.0,
                        orig.w, orig.i, orig.j, orig.k,
                        smoothed_abs.w, smoothed_abs.i, smoothed_abs.j, smoothed_abs.k,
                        angle_deg,
                    ));
                } else {
                    comparison.push_str(&format!(
                        "  {:>10.1} | ({:>+.8},{:>+.8},{:>+.8},{:>+.8}) | (no smooth)                                        |\n",
                        ts as f64 / 1000.0, orig.w, orig.i, orig.j, orig.k,
                    ));
                }
            }
        }

        format!(
            "=== StabilizerEngine Diagnostic ===\n\
             quaternions: {} samples, range: {}\n\
             smoothed_quaternions: {} samples, stab_data: {} frames\n\
             duration_ms: {:.1}, camera_fov_deg: {:.1}\n\
             lens: {}\n\
             pipeline: fromQuaternions → smooth → compute_transforms (无 IMU 积分)\n\
             \n=== SMOOTH 前后四元数对比 (30 采样点) ===\n\
             {}",
            q_count,
            q_range,
            sq_count,
            stab_count,
            self.duration_ms(),
            self.camera_diagonal_fov_deg(),
            lens_info,
            comparison,
        )
    }

    /// 导出积分结果 CSV：timestamp_us,w,x,y,z
    #[wasm_bindgen(js_name = dumpOrigCsv)]
    pub fn dump_orig_csv(&self) -> String {
        let mut csv = String::from("timestamp_us,w,x,y,z\n");
        for (&ts, orig) in &self.quaternions {
            csv.push_str(&format!(
                "{},{:.8},{:.8},{:.8},{:.8}\n",
                ts, orig.w, orig.i, orig.j, orig.k,
            ));
        }
        csv
    }

    /// 导出 smooth 结果 CSV：timestamp_us,w,x,y,z
    #[wasm_bindgen(js_name = dumpSmoothedCsv)]
    pub fn dump_smoothed_csv(&self) -> String {
        let mut csv = String::from("timestamp_us,w,x,y,z\n");
        for (&ts, orig) in &self.quaternions {
            let correction = self
                .smoothed_quaternions
                .get(&ts)
                .copied()
                .unwrap_or(nalgebra::UnitQuaternion::identity());
            let smoothed_abs = orig * correction.inverse();
            csv.push_str(&format!(
                "{},{:.8},{:.8},{:.8},{:.8}\n",
                ts, smoothed_abs.w, smoothed_abs.i, smoothed_abs.j, smoothed_abs.k,
            ));
        }
        csv
    }

    /// 导出完整姿态序列 JSON：每帧 orig（积分）、smoothed（EIS target 绝对 = orig·correction⁻¹）、
    /// correction（apply 用 = smoothed⁻¹·orig）。
    /// 同时输出三者的 Euler 角（roll/pitch/yaw, 度）方便对比。
    /// 手动拼 JSON，不依赖 serde_json。
    #[wasm_bindgen(js_name = dumpPosesJson)]
    pub fn dump_poses_json(&self) -> String {
        if self.quaternions.is_empty() {
            return r#"{"count":0,"poses":[]}"#.to_string();
        }
        let rad2deg = 180.0 / std::f64::consts::PI;
        let mut poses: Vec<String> = Vec::with_capacity(self.quaternions.len());
        for (&ts, orig) in &self.quaternions {
            let correction = self
                .smoothed_quaternions
                .get(&ts)
                .copied()
                .unwrap_or(nalgebra::UnitQuaternion::identity());
            let smoothed_abs = orig * correction.inverse();

            // Euler angles (roll, pitch, yaw) in degrees — nalgebra euler_angles() returns (roll, pitch, yaw)
            let (or, op, oy) = orig.euler_angles();
            let (sr, sp, sy) = smoothed_abs.euler_angles();
            let (cr, cp, cy) = correction.euler_angles();

            poses.push(format!(
                concat!(
                    r#"{{"ts_us":{},"ts_s":{:.6},"#,
                    r#""orig":[{:.10},{:.10},{:.10},{:.10}],"#,
                    r#""orig_euler_deg":[{:.4},{:.4},{:.4}],"#,
                    r#""smoothed":[{:.10},{:.10},{:.10},{:.10}],"#,
                    r#""smoothed_euler_deg":[{:.4},{:.4},{:.4}],"#,
                    r#""correction":[{:.10},{:.10},{:.10},{:.10}],"#,
                    r#""correction_euler_deg":[{:.4},{:.4},{:.4}]}}"#,
                ),
                ts,
                ts as f64 / 1_000_000.0,
                orig.w,
                orig.i,
                orig.j,
                orig.k,
                or * rad2deg,
                op * rad2deg,
                oy * rad2deg,
                smoothed_abs.w,
                smoothed_abs.i,
                smoothed_abs.j,
                smoothed_abs.k,
                sr * rad2deg,
                sp * rad2deg,
                sy * rad2deg,
                correction.w,
                correction.i,
                correction.j,
                correction.k,
                cr * rad2deg,
                cp * rad2deg,
                cy * rad2deg,
            ));
        }
        format!(
            r#"{{"count":{},"poses":[{}]}}"#,
            poses.len(),
            poses.join(",")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nalgebra::{Quaternion, UnitQuaternion, Vector3};

    #[test]
    fn device_targets_interpolate_and_remain_authoritative() {
        let current = UnitQuaternion::from_axis_angle(&Vector3::x_axis(), 0.6);
        let target_start = UnitQuaternion::from_axis_angle(&Vector3::y_axis(), 0.2);
        let target_end = UnitQuaternion::from_axis_angle(&Vector3::y_axis(), 0.8);
        let pack = |timestamp: f64, q: UnitQuaternion<f64>| [timestamp, q.w, q.i, q.j, q.k];
        let currents: Vec<f64> = [0.0, 500.0, 1000.0]
            .into_iter()
            .flat_map(|timestamp| pack(timestamp, current))
            .collect();
        let targets: Vec<f64> = pack(0.0, target_start)
            .into_iter()
            .chain(pack(1000.0, target_end))
            .collect();
        let mut engine = StabilizerEngine::from_quaternions(&currents, 3);
        engine.set_raw_imu(&[0.0, 1.0, 2.0, 3.0, 0.0, 0.0, 9.81], 1);
        engine.set_stabilization_targets(&targets, 2);
        let expected = target_start.slerp(&target_end, 0.5).inverse() * current;
        let assert_correction = |engine: &StabilizerEngine| {
            let values = engine.get_correction_quaternion(500.0, 0.0, 0.0);
            let correction = UnitQuaternion::from_quaternion(Quaternion::new(
                values[0] as f64,
                values[1] as f64,
                values[2] as f64,
                values[3] as f64,
            ));
            assert!(correction.angle_to(&expected) < 1e-6);
        };
        assert_correction(&engine);
        engine.integrate(1, false).unwrap();
        engine.smooth(10, &[0.5, 30., 0., 0.]).unwrap();
        assert_correction(&engine);
        assert_eq!(engine.quaternion_count(), 3);
        engine.set_stabilization_targets(&[], 0);
        assert!(engine.external_stabilization_targets.is_empty());
        assert!(engine.smoothed_quaternions.is_empty());
    }
    #[test]
    fn public_fusion_rejects_unsupported_methods_without_replacing_the_track() {
        let imu = [
            100_000.0, 3.0, 0.0, 0.0, 0.0, 0.0, 9.81, 101_000.0, 3.0, 0.0, 0.0, 0.0, 0.0, 9.81,
        ];
        let mut engine = StabilizerEngine::new(&imu, 2);
        engine.integrate(1, false).unwrap();
        engine.smooth(10, &[0.5, 30., 0., 0.]).unwrap();
        let correction = engine.get_correction_quaternion(1_000.0, 0.0, 0.0);
        assert_ne!(correction, [1.0, 0.0, 0.0, 0.0]);
        for method in [0, 2, 3, 4, 5, 6, 7, 8, 9, 100, 255] {
            assert!(engine.integrate(method, false).is_err());
            assert_eq!(
                engine.get_correction_quaternion(1_000.0, 0.0, 0.0),
                correction
            );
        }
        for method in [0, 1, 2, 4, 5, 6, 7, 8, 9, 100, 255] {
            assert!(engine.smooth(method, &[0.5]).is_err());
            assert_eq!(
                engine.get_correction_quaternion(1_000.0, 0.0, 0.0),
                correction
            );
        }
        assert!(engine
            .replace_smoothed_targets(&[42.0, 1.0, 0.0, 0.0, 0.0])
            .is_err());
        assert_eq!(
            engine.get_correction_quaternion(1_000.0, 0.0, 0.0),
            correction
        );
        for bad_track in [
            &[0.0, 1.0][..],
            &[0.0, 0.0, 0.0, 0.0, 0.0][..],
            &[0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0][..],
        ] {
            assert!(engine.replace_fused_orientations(bad_track).is_err());
            assert_eq!(
                engine.get_correction_quaternion(1_000.0, 0.0, 0.0),
                correction
            );
        }
        engine
            .replace_fused_orientations(&[0.0, 0.0, 1.0, 0.0, 0.0])
            .unwrap();
        assert_eq!(
            engine.get_source_orientation(0.0, 0.0),
            [0.0, 1.0, 0.0, 0.0]
        );
        assert_eq!(
            engine.get_correction_quaternion(1_000.0, 0.0, 0.0),
            [1.0, 0.0, 0.0, 0.0],
        );
        assert_eq!(engine.get_time_offset_us(), 100_000.0);
    }

    #[test]
    fn presentation_pts_maps_to_local_capture_center() {
        assert_eq!(
            capture_center_local_us(1_000_000.0, 20_000, 0, false),
            980_000.0
        );
    }

    #[test]
    fn raw_imu_capture_queries_preserve_signed_video_origin() {
        let make_engine = |origin: i64, provider_fused: bool| {
            let samples: Vec<f64> = (0..2_001)
                .flat_map(|i| {
                    let t = i as f64 / 1_000.0;
                    [
                        (origin + i * 1_000) as f64,
                        20.0 * (t * 7.0).sin(),
                        10.0 * (t * 3.0).cos(),
                        30.0 * t,
                        0.0,
                        0.0,
                        9.81,
                    ]
                })
                .collect();
            let mut engine = StabilizerEngine::new(&samples, 2_001);
            engine.integrate(1, false).unwrap();
            if provider_fused {
                let track: Vec<_> = engine
                    .quaternions
                    .iter()
                    .flat_map(|(&timestamp_us, q)| [timestamp_us as f64, q.w, q.i, q.j, q.k])
                    .collect();
                engine.replace_fused_orientations(&track).unwrap();
            }
            let fixed: TimeQuat = engine
                .quaternions
                .keys()
                .map(|&t| (t, Quat64::identity()))
                .collect();
            engine
                .replace_smoothed_targets(&pose_track::pack(&fixed))
                .unwrap();
            engine.set_imu_timestamps_video_relative(true);
            engine.compute_transforms(30.0, 2_000.0, 64, 48, 64, 48, 1.0, 20.0, 1.0);
            engine
        };
        let assert_same = |actual: Vec<f32>, expected: Vec<f32>| {
            assert!(!actual.is_empty());
            assert_eq!(actual.len(), expected.len());
            for (a, b) in actual.iter().zip(expected) {
                assert!((a - b).abs() < 1e-5, "capture query mismatch: {a} != {b}");
            }
        };

        for provider_fused in [false, true] {
            let mut reference = make_engine(0, provider_fused);
            for origin in [100_049, -157_558, 0] {
                let mut shifted = make_engine(origin, provider_fused);
                for sync_ms in [0.0, 7.0, -3.0] {
                    reference.set_sync_offset(sync_ms);
                    shifted.set_sync_offset(sync_ms);
                    for timestamp_us in [600_000.0, 1_400_000.0] {
                        let source_pts = timestamp_us + origin as f64;
                        for readout_ms in [0.0, 20.0] {
                            assert_same(
                                shifted.get_correction_quaternion(source_pts, readout_ms, 0.0),
                                reference.get_correction_quaternion(timestamp_us, readout_ms, 0.0),
                            );
                        }
                        for direction in 0..4 {
                            assert_same(
                                shifted.get_rolling_shutter_corrections(
                                    source_pts, 20.0, direction, 8, 0.0,
                                ),
                                reference.get_rolling_shutter_corrections(
                                    timestamp_us,
                                    20.0,
                                    direction,
                                    8,
                                    0.0,
                                ),
                            );
                            assert_same(
                                shifted.get_rolling_shutter_corrections_to_frame_center(
                                    source_pts, 20.0, direction, 8, 0.0,
                                ),
                                reference.get_rolling_shutter_corrections_to_frame_center(
                                    timestamp_us,
                                    20.0,
                                    direction,
                                    8,
                                    0.0,
                                ),
                            );
                        }
                        assert_same(
                            shifted.get_frame_transform(source_pts, 0.0),
                            reference.get_frame_transform(timestamp_us, 0.0),
                        );
                    }
                }
            }
            let mut absolute_clock = make_engine(2_499_633, provider_fused);
            absolute_clock.set_imu_timestamps_video_relative(false);
            reference.set_sync_offset(0.0);
            assert_same(
                absolute_clock.get_correction_quaternion(600_000.0, 20.0, 0.0),
                reference.get_correction_quaternion(600_000.0, 20.0, 0.0),
            );
        }
    }

    #[test]
    fn negative_preroll_and_positive_absolute_origin_share_rebased_timeline() {
        assert_eq!(capture_center_local_us(0.0, 0, -157_558, false), 157_558.0);
        assert_eq!(capture_center_local_us(0.0, 0, 2_499_633, false), 0.0);
        assert_eq!(
            capture_center_local_us(2_499_633.0, 0, 2_499_633, false),
            2_499_633.0
        );
        assert_eq!(
            capture_center_local_us(1_000_000.0, 20_000, 0, false),
            980_000.0
        );
    }

    #[test]
    fn scales_the_exposure_interval_with_the_motion_clock() {
        let mut engine = StabilizerEngine::from_quaternions(
            &[0.0, 1.0, 0.0, 0.0, 0.0, 200_000_000.0, 1.0, 0.0, 0.0, 0.0],
            2,
        );
        engine.set_sync_offset(4.0);
        engine.set_sync_drift_ppm(350.0);
        assert!((engine.motion_time_us(100e6) - 99_961_000.0).abs() < 1e-6);
        assert!((engine.motion_readout_us(-10_010.0) - 9_996.5).abs() < 1e-9);
    }

    /// Regression: `smooth()` stores the target-to-source correction
    /// (`smoothed^-1 * orig`) consumed by both planar and panorama shaders.
    /// 输入恒定 (orig 不变) 时 correction 应为 identity。
    /// 历史回归: 曾把它存成 absolute 导致主界面预览全黑（画面被绝对相机姿态旋转出视野）。
    #[test]
    fn smoothed_quaternions_are_correction_form() {
        let mut quats = TimeQuat::new();
        let q = UnitQuaternion::from_quaternion(Quaternion::new(1.0, 0.1, 0.2, 0.3));
        for i in 0..50 {
            quats.insert(i * 1000, q);
        }

        let mut engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions: quats,
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };
        engine.smooth(10, &[0.5, 30., 0., 0.]).unwrap();

        let correction = engine
            .smoothed_quaternions
            .values()
            .next()
            .copied()
            .unwrap();
        // smoothed≈orig=q ⇒ correction = q^-1 * q ≈ identity.
        let inner = correction.into_inner();
        assert!(
            (inner.w - 1.0).abs() < 1e-3
                && inner.i.abs() < 1e-3
                && inner.j.abs() < 1e-3
                && inner.k.abs() < 1e-3,
            "expected correction ≈ identity, got w={} xyz=({},{},{})",
            inner.w,
            inner.i,
            inner.j,
            inner.k,
        );
    }

    /// Regression: get_correction_quaternion returns `smoothed^-1 * orig`.
    /// Constant input must still produce identity.
    #[test]
    fn correction_quaternion_is_identity_when_smoothed_equals_original() {
        let mut quats = TimeQuat::new();
        let q = UnitQuaternion::from_euler_angles(0.1, 0.2, 0.3);
        for i in 0..50 {
            quats.insert(i * 1000, q);
        }
        let mut engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions: quats,
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };
        engine.smooth(10, &[0.5, 30., 0., 0.]).unwrap();

        let c = engine.get_correction_quaternion(10_000.0, 0.0, 0.0);
        assert!(
            (c[0] - 1.0).abs() < 1e-3,
            "correction.w expected ~1, got {}",
            c[0]
        );
        assert!(c[1].abs() < 1e-3 && c[2].abs() < 1e-3 && c[3].abs() < 1e-3);
    }

    #[test]
    fn recorded_panorama_target_is_bound_to_the_frame() {
        let turn = |time: i64, scale: f64| {
            UnitQuaternion::from_euler_angles(0.0, 0.0, time as f64 * scale)
        };
        let current = (0..=100_000)
            .step_by(1_000)
            .flat_map(|t| {
                let q = turn(t, 0.00001);
                [t as f64, q.w, q.i, q.j, q.k]
            })
            .collect::<Vec<_>>();
        let mut engine = StabilizerEngine::from_quaternions(&current, 101);
        let targets = [20_000, 50_000, 80_000].map(|t| {
            let q = turn(t, -0.00002);
            [t as f64, q.w, q.i, q.j, q.k]
        });
        engine.set_stabilization_targets(targets.as_flattened(), 3);
        for offset in [-5.0, 0.0, 5.0] {
            engine.set_sync_offset(offset);
            let center = engine.get_device_panorama_correction(50_000.0, 50_000.0, 20.0);
            let rows = engine.get_device_panorama_rows(50_000.0, 50_000.0, 20.0, 0, 3);
            for (values, time) in [
                (&center[..], 40_000),
                (&rows[0..4], 30_000),
                (&rows[8..12], 50_000),
            ] {
                let q = UnitQuaternion::from_quaternion(Quaternion::new(
                    values[0] as f64,
                    values[1] as f64,
                    values[2] as f64,
                    values[3] as f64,
                ));
                let raw = turn(time - (offset * 1000.0) as i64, 0.00001);
                assert!((raw * q.inverse()).angle_to(&turn(50_000, -0.00002)) < 1e-6);
            }
        }
    }

    #[test]
    fn panorama_correction_maps_target_pose_to_source_pose() {
        let source = UnitQuaternion::from_euler_angles(0.45, -0.2, 0.7);
        let target = UnitQuaternion::from_euler_angles(-0.15, 0.35, -0.4);
        let mut engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions: [(0, source)].into_iter().collect(),
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };
        engine
            .smoothed_quaternions
            .insert(0, target.inverse() * source);

        let values = engine.get_correction_quaternion(0.0, 0.0, 0.0);
        let correction = UnitQuaternion::from_quaternion(Quaternion::new(
            values[0] as f64,
            values[1] as f64,
            values[2] as f64,
            values[3] as f64,
        ));

        assert!((source * correction.inverse()).angle_to(&target) < 1e-6);
    }

    #[test]
    fn provider_target_survives_non_commuting_turns() {
        let quaternions: TimeQuat = (0..120)
            .map(|i| {
                let t = i as f64 / 119.0;
                (
                    i * 10_000,
                    UnitQuaternion::from_euler_angles(0.35, t * 1.8, 0.45),
                )
            })
            .collect();
        let expected = quaternions
            .iter()
            .map(|(&ts, q)| (ts, UnitQuaternion::from_euler_angles(0.1, -0.2, 0.35) * q))
            .collect::<TimeQuat>();
        let mut engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions,
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };

        engine
            .replace_smoothed_targets(&pose_track::pack(&expected))
            .unwrap();

        for (timestamp, correction) in &engine.smoothed_quaternions {
            let reconstructed = engine.quaternions[timestamp] * correction.inverse();
            assert!(reconstructed.angle_to(&expected[timestamp]) < 1e-9);
        }
    }

    #[test]
    fn rolling_shutter_corrections_follow_visual_sensor_order() {
        let quaternions: TimeQuat = [(-5_000, -0.1), (0, 0.0), (5_000, 0.1)]
            .into_iter()
            .map(|(timestamp, yaw)| (timestamp, UnitQuaternion::from_euler_angles(0.0, yaw, 0.0)))
            .collect();
        let smoothed_quaternions: TimeQuat = quaternions
            .keys()
            .map(|&timestamp| (timestamp, UnitQuaternion::identity()))
            .collect();
        let engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions,
            smoothed_quaternions,
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };

        let top_to_bottom = engine.get_rolling_shutter_corrections(0.0, 10.0, 0, 3, 0.0);
        let bottom_to_top = engine.get_rolling_shutter_corrections(0.0, 10.0, 1, 3, 0.0);
        let left_to_right = engine.get_rolling_shutter_corrections(0.0, 10_010.0, 2, 3, 0.0);
        assert_eq!(top_to_bottom.len(), 12);
        assert_eq!(bottom_to_top.len(), 12);
        for row in 0..3 {
            for component in 0..4 {
                assert!(
                    (top_to_bottom[row * 4 + component] - bottom_to_top[(2 - row) * 4 + component])
                        .abs()
                        < 1e-6
                );
            }
        }
        for (vertical, horizontal) in top_to_bottom.iter().zip(left_to_right) {
            assert!((vertical - horizontal).abs() < 1e-6);
        }
        assert_ne!(&top_to_bottom[0..4], &top_to_bottom[8..12]);
        assert!(engine
            .get_rolling_shutter_corrections(0.0, 0.0, 0, 3, 0.0)
            .is_empty());
    }

    #[test]
    fn frame_center_rolling_shutter_target_is_identity_at_sensor_midpoint() {
        let quaternions: TimeQuat = [(-5_000, -0.1), (0, 0.0), (5_000, 0.1)]
            .into_iter()
            .map(|(timestamp, yaw)| (timestamp, UnitQuaternion::from_euler_angles(0.0, yaw, 0.0)))
            .collect();
        let smoothed_quaternions: TimeQuat = quaternions
            .keys()
            .map(|&timestamp| (timestamp, UnitQuaternion::from_euler_angles(0.0, 0.25, 0.0)))
            .collect();
        let engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions,
            smoothed_quaternions,
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };

        let center = engine.get_rolling_shutter_corrections_to_frame_center(0.0, 10.0, 0, 3, 0.0);
        assert!((center[4] - 1.0).abs() < 1e-6);
        assert!(center[5..8].iter().all(|value| value.abs() < 1e-6));

        let smoothed = engine.get_rolling_shutter_corrections(0.0, 10.0, 0, 3, 0.0);
        assert!((smoothed[4] - center[4]).abs() > 1e-3);
    }

    /// 核心对齐测试：模拟真实手持抖动数据（有明显运动的四元数），
    /// 验证 smooth + compute_transforms 全链路产出非单位校正矩阵。
    /// 如果 max correction ≈ 0，说明平滑算法没有起作用。
    #[test]
    fn realistic_motion_produces_visible_correction() {
        // 模拟 200 个四元数样本 (约 1 秒 @200Hz)
        // 制造一个正弦摇晃：pitch ±5°, yaw ±3°
        let mut quats = TimeQuat::new();
        let sample_count = 200;
        let dt_us = 5_000i64; // 5ms per sample = 200Hz
        for i in 0..sample_count {
            let t = i as f64 / sample_count as f64; // 0..1
            let pitch = (t * 20.0 * std::f64::consts::PI).sin() * 5.0_f64.to_radians();
            let yaw = (t * 14.0 * std::f64::consts::PI).sin() * 3.0_f64.to_radians();
            let q = UnitQuaternion::from_euler_angles(pitch, yaw, 0.0);
            quats.insert(i * dt_us, q);
        }

        let mut engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions: quats,
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };

        // Offline IIR baseline, strength 0.5
        engine.smooth(10, &[0.5, 30., 0., 0.]).unwrap();

        // 校正四元数不能全是 identity
        let max_correction_angle: f64 = engine
            .smoothed_quaternions
            .values()
            .map(|q| q.angle())
            .fold(0.0, f64::max);
        let max_deg = max_correction_angle * 180.0 / std::f64::consts::PI;

        assert!(
            max_deg > 0.5,
            "smoothing 应产出明显校正 (>0.5°)，但 max correction 仅 {:.4}°。\n\
             这意味着 smoothed ≈ original，增稳无效果。",
            max_deg,
        );

        // 计算帧变换并检查 inv_h 不是单位阵
        engine.compute_transforms(
            30.0,                                                        // fps
            (sample_count as f64 * dt_us as f64) / 1_000_000.0 * 1000.0, // duration_ms
            1920,
            1080, // width, height
            1920,
            1080, // output
            1.0,  // fov
            0.0,  // frame_readout_time
            1.0,  // lens_correction_amount
        );

        // 取中间帧的矩阵，检查不是单位阵
        let mid_ts = (sample_count / 2) as i64 * dt_us;
        let tf_data = engine.get_frame_transform(mid_ts as f64, 0.0);
        assert!(tf_data.len() >= 25, "应有至少 25 个 float");

        let inv_h = &tf_data[16..25];
        let off_diag_sum: f32 = inv_h[1].abs()
            + inv_h[2].abs()
            + inv_h[3].abs()
            + inv_h[5].abs()
            + inv_h[6].abs()
            + inv_h[7].abs();
        assert!(
            off_diag_sum > 0.001,
            "inv_h 矩阵的非对角元素应非零（有旋转校正），但 off_diag_sum={:.6}。\n\
             这意味着增稳 shader 不会产生任何画面变化。",
            off_diag_sum,
        );
    }

    /// 验证：如果四元数只有微小变化（DJI AHRS 类似），校正也应该很小但不为零。
    /// 这帮助区分"无运动"和"数据加载错误"。
    #[test]
    fn tiny_motion_produces_proportional_correction() {
        let mut quats = TimeQuat::new();
        let sample_count = 400;
        let dt_us = 5_000i64;
        for i in 0..sample_count {
            let t = i as f64 / sample_count as f64;
            // 极小运动：pitch ±0.2°, yaw ±0.1°
            let pitch = (t * 20.0 * std::f64::consts::PI).sin() * 0.2_f64.to_radians();
            let yaw = (t * 14.0 * std::f64::consts::PI).sin() * 0.1_f64.to_radians();
            let q = UnitQuaternion::from_euler_angles(pitch, yaw, 0.0);
            quats.insert(i * dt_us, q);
        }

        let mut engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions: quats,
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: None,
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };
        engine.smooth(10, &[0.5, 30., 0., 0.]).unwrap();

        let max_deg: f64 = engine
            .smoothed_quaternions
            .values()
            .map(|q| q.angle() * 180.0 / std::f64::consts::PI)
            .fold(0.0, f64::max);

        eprintln!("[tiny_motion] max correction = {:.4}°", max_deg);
        // 微小运动应产生微小但非零的校正
        assert!(
            max_deg > 0.01,
            "even tiny motion should produce some correction: {:.4}°",
            max_deg
        );
        assert!(
            max_deg < 1.0,
            "tiny motion correction should be small: {:.4}°",
            max_deg
        );
    }

    /// 端到端集成测试：用真实 DJI Action 4 视频走完整 pipeline，
    /// dump 多帧的 inv_h 矩阵和 UV 映射结果。
    #[test]
    fn test_real_dji_action4_full_pipeline() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../.stage/gyro-fixtures/action4/DJI_20260107194958_0373_D.MP4");
        if !path.is_file() {
            eprintln!("Skipping: DJI test video not found");
            return;
        }
        let data = std::fs::read(path).unwrap();
        let telemetry = media_telemetry_parser::parse_file(&data).unwrap();

        // 构建引擎
        let quats: Vec<(i64, UnitQuaternion<f64>)> = telemetry
            .quaternions
            .iter()
            .map(|q| {
                let uq =
                    UnitQuaternion::from_quaternion(nalgebra::Quaternion::new(q.w, q.x, q.y, q.z));
                (q.timestamp_us, uq)
            })
            .collect();

        let mut raw_quats = TimeQuat::new();
        for (ts, q) in &quats {
            raw_quats.insert(*ts, *q);
        }

        let lens = telemetry
            .lens_profile
            .as_ref()
            .expect("should have lens profile");
        eprintln!(
            "lens: fx={:.2} fy={:.2} cx={:.2} cy={:.2} k={:?}",
            lens.camera_matrix[0],
            lens.camera_matrix[1],
            lens.camera_matrix[2],
            lens.camera_matrix[3],
            &lens.distortion_coeffs
        );

        let mut engine = StabilizerEngine {
            raw_imu: Vec::new(),
            quaternions: raw_quats,
            smoothed_quaternions: BTreeMap::new(),
            video_frame_times: Vec::new(),
            external_stabilization_targets: TimeQuat::new(),
            device_frame_orientations: BTreeMap::new(),
            stab_data: BTreeMap::new(),
            lens: Some(media_telemetry_types::LensProfile {
                camera_matrix: lens.camera_matrix,
                distortion_coeffs: lens.distortion_coeffs.clone(),
                calib_width: lens.calib_width,
                calib_height: lens.calib_height,
            }),
            time_offset_us: 0,
            video_relative_imu: false,
            sync_offset_us: 0,
            sync_drift: 0.0,
            render_width: 0,
            render_height: 0,
            render_output_width: 0,
            render_output_height: 0,
            render_fov: 1.0,
            render_frame_readout_time: 0.0,
            render_lens_correction: 1.0,
        };

        // Smooth
        engine.smooth(10, &[0.5, 30., 0., 0.]).unwrap();
        eprintln!(
            "smoothed_quaternions: {}",
            engine.smoothed_quaternions.len()
        );

        // Compute transforms (50fps, ~35s, 3840x2880, no RS)
        engine.compute_transforms(50.0, 35018.8, 3840, 2880, 3840, 2880, 1.0, 0.0, 1.0);
        eprintln!("stab_data: {} frames", engine.stab_data.len());

        // 采样 10 帧的 inv_h 矩阵
        let test_timestamps_us: Vec<i64> = vec![
            0, 1_000_000, 2_000_000, 5_000_000, 10_000_000, 15_000_000, 20_000_000, 25_000_000,
            30_000_000, 34_000_000,
        ];

        let fx = lens.camera_matrix[0] as f32;
        let fy = lens.camera_matrix[1] as f32;
        let cx = lens.camera_matrix[2] as f32;
        let cy = lens.camera_matrix[3] as f32;

        eprintln!("\n=== Frame transform + UV mapping (center pixel) ===");
        eprintln!("ts_s     | inv_h[0,0]  inv_h[0,2]  inv_h[2,2] | center_shift_px");

        for &ts_us in &test_timestamps_us {
            let frame_data = engine.get_frame_transform(ts_us as f64, 0.0);
            if frame_data.len() < 25 {
                continue;
            }

            let m: Vec<f32> = frame_data[16..25].to_vec();

            // 复刻 shader 公式：center pixel (1920, 1440) 的 UV
            let vpx = 1920.0_f32;
            let vpy = 1440.0_f32;
            let dir_x = m[0] * vpx + m[1] * vpy + m[2];
            let dir_y = m[3] * vpx + m[4] * vpy + m[5];
            let dir_z = m[6] * vpx + m[7] * vpy + m[8];
            let ptx = dir_x / dir_z;
            let pty = dir_y / dir_z;

            // fisheye distort
            let k = &frame_data[8..12];
            let r = (ptx * ptx + pty * pty).sqrt();
            let theta = r.atan();
            let theta2 = theta * theta;
            let theta_d = theta
                * (1.0
                    + k[0] * theta2
                    + k[1] * theta2 * theta2
                    + k[2] * theta2.powi(3)
                    + k[3] * theta2.powi(4));
            let scale = if r < 1e-6 { 1.0 } else { theta_d / r };
            let src_x = fx * (ptx * scale) + cx;
            let src_y = fy * (pty * scale) + cy;
            let shift_x = src_x - vpx;
            let shift_y = src_y - vpy;

            eprintln!(
                "{:>6.1}s  | {:>10.6} {:>10.4} {:>10.6} | ({:>+7.1}, {:>+7.1}) px",
                ts_us as f64 / 1_000_000.0,
                m[0],
                m[2],
                m[8],
                shift_x,
                shift_y
            );
        }

        // 验证：帧间 shift 应有变化（不同帧不同校正）
        let frame0 = engine.get_frame_transform(0.0, 0.0);
        let frame500 = engine.get_frame_transform(10_000_000.0, 0.0);
        assert!(frame0.len() >= 25 && frame500.len() >= 25);
        let diff: f32 = (16..25).map(|i| (frame0[i] - frame500[i]).abs()).sum();
        eprintln!("\ninv_h diff between frame 0 and frame 10s: {:.6}", diff);
        assert!(diff > 0.001, "帧间 inv_h 应有变化，实际 diff={:.8}", diff);
    }
}
