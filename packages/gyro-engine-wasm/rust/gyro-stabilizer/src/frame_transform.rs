use crate::types::{interpolate_rotation, FrameTransform, KernelParams, TimeQuat};
use nalgebra::{Matrix3, UnitQuaternion};

pub(crate) struct DeviceFramePose {
    pub target: UnitQuaternion<f64>,
    pub center_us: f64,
    pub current_at_center: Option<UnitQuaternion<f64>>,
    pub preserve_fisheye: bool,
}

pub(crate) fn compute_frame_transform(
    timestamp_us: i64,
    quaternions: &TimeQuat,
    smoothed_quaternions: &TimeQuat,
    width: u32,
    height: u32,
    output_width: u32,
    output_height: u32,
    focal_length: (f64, f64),
    principal_point: (f64, f64),
    distortion_coeffs: [f64; 4],
    fov: f64,
    frame_readout_time_ms: f64,
    lens_correction_amount: f64,
    device_pose: Option<DeviceFramePose>,
) -> FrameTransform {
    // Gyroflow packs direction into the signed duration:
    // +ms top→bottom, -ms bottom→top, +(10000+ms) left→right,
    // -(10000+ms) right→left.
    let packed_readout_ms = frame_readout_time_ms.abs();
    let horizontal = packed_readout_ms >= 10_000.0;
    let readout_ms = if horizontal {
        packed_readout_ms - 10_000.0
    } else {
        packed_readout_ms
    };
    let reverse = frame_readout_time_ms < 0.0;
    let sample_count = if readout_ms > 0.0 {
        if horizontal {
            width
        } else {
            height
        }
    } else {
        1
    };
    let fisheye = device_pose
        .as_ref()
        .is_some_and(|pose| pose.preserve_fisheye);
    let inverse_intrinsics = if fisheye {
        None
    } else {
        output_intrinsics_inverse(focal_length, fov, output_width, output_height)
    };
    let center_slot = u32::from(fisheye && readout_ms > 0.0);
    let intervals = if fisheye {
        sample_count.saturating_sub(1).max(1)
    } else {
        sample_count
    };
    let sample_readout_time_us = (readout_ms * 1000.0) / intervals as f64;
    // The encoder timestamps each frame at EOF/readout completion.
    // Physical exposure runs from EOF-readout through EOF, with the visual
    // reference pose at EOF-readout/2.
    let center_ts = device_pose
        .as_ref()
        .map_or(timestamp_us as f64 - readout_ms * 500.0, |pose| {
            pose.center_us
        });
    let start_ts = center_ts - readout_ms * 500.0;

    let mut matrices = Vec::with_capacity((sample_count + center_slot) as usize);
    let base_rotation = if let Some(pose) = &device_pose {
        pose.target.inverse()
    } else {
        interpolate_quat(smoothed_quaternions, center_ts)
            * interpolate_quat(quaternions, center_ts).inverse()
    };
    let current_at_center = device_pose.and_then(|pose| pose.current_at_center);

    for index in 0..sample_count + center_slot {
        let at_center = readout_ms == 0.0 || index < center_slot;
        let sample = index.saturating_sub(center_slot);
        let readout_index = if reverse {
            sample_count - 1 - sample
        } else {
            sample
        };
        let current = if at_center {
            current_at_center.unwrap_or_else(|| interpolate_quat(quaternions, center_ts))
        } else {
            let time = start_ts + sample_readout_time_us * readout_index as f64;
            interpolate_quat(quaternions, time)
        };
        matrices.push(inverse_projection(
            &(base_rotation * current),
            inverse_intrinsics.as_ref(),
            fisheye,
        ));
    }

    let kernel_params = KernelParams {
        width: width as i32,
        height: height as i32,
        output_width: output_width as i32,
        output_height: output_height as i32,
        f: [focal_length.0 as f32, focal_length.1 as f32],
        c: [principal_point.0 as f32, principal_point.1 as f32],
        k: [
            distortion_coeffs[0] as f32,
            distortion_coeffs[1] as f32,
            distortion_coeffs[2] as f32,
            distortion_coeffs[3] as f32,
        ],
        fov: fov as f32,
        // Frame payload flags: bit 0 is the readout axis, bit 1 is the fisheye output.
        r_limit: if horizontal && readout_ms > 0.0 {
            1.0
        } else {
            0.0
        } + if fisheye { 2.0 } else { 0.0 },
        lens_correction: lens_correction_amount as f32,
        matrix_count: (sample_count + center_slot) as i32,
    };

    FrameTransform {
        matrices,
        kernel_params,
        fov,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn compute_frame_transform_from_corrections(
    corrections: &[UnitQuaternion<f64>],
    width: u32,
    height: u32,
    output_width: u32,
    output_height: u32,
    focal_length: (f64, f64),
    principal_point: (f64, f64),
    distortion_coeffs: [f64; 4],
    fov: f64,
    lens_correction_amount: f64,
    horizontal: bool,
    preserve_fisheye: bool,
) -> FrameTransform {
    let inverse_intrinsics = if preserve_fisheye {
        None
    } else {
        output_intrinsics_inverse(focal_length, fov, output_width, output_height)
    };
    let matrices = corrections
        .iter()
        .map(|rotation| inverse_projection(rotation, inverse_intrinsics.as_ref(), preserve_fisheye))
        .collect();

    FrameTransform {
        matrices,
        kernel_params: KernelParams {
            width: width as i32,
            height: height as i32,
            output_width: output_width as i32,
            output_height: output_height as i32,
            f: [focal_length.0 as f32, focal_length.1 as f32],
            c: [principal_point.0 as f32, principal_point.1 as f32],
            k: distortion_coeffs.map(|value| value as f32),
            fov: fov as f32,
            r_limit: if horizontal { 1.0 } else { 0.0 } + if preserve_fisheye { 2.0 } else { 0.0 },
            lens_correction: lens_correction_amount as f32,
            matrix_count: corrections.len() as i32,
        },
        fov,
    }
}

fn output_intrinsics_inverse(
    focal_length: (f64, f64),
    fov: f64,
    width: u32,
    height: u32,
) -> Option<Matrix3<f64>> {
    let mut output = Matrix3::identity();
    output[(0, 0)] = focal_length.0 / fov;
    output[(1, 1)] = focal_length.1 / fov;
    output[(0, 2)] = width as f64 / 2.0;
    output[(1, 2)] = height as f64 / 2.0;
    output.try_inverse()
}

fn inverse_projection(
    correction: &UnitQuaternion<f64>,
    inverse_intrinsics: Option<&Matrix3<f64>>,
    fisheye: bool,
) -> [f32; 9] {
    let mut rotation = *correction.to_rotation_matrix().matrix();
    // Change from the IMU axes to the image axes while preserving the rotation.
    rotation[(0, 1)] = -rotation[(0, 1)];
    rotation[(0, 2)] = -rotation[(0, 2)];
    rotation[(1, 0)] = -rotation[(1, 0)];
    rotation[(2, 0)] = -rotation[(2, 0)];
    let inverse = if fisheye {
        rotation.transpose()
    } else {
        // (K R)^-1 = R^T K^-1. The output camera is shared by all rows.
        inverse_intrinsics.map_or_else(Matrix3::identity, |k| rotation.transpose() * k)
    };
    std::array::from_fn(|index| inverse[(index / 3, index % 3)] as f32)
}

pub fn interpolate_quat(quats: &TimeQuat, ts: f64) -> UnitQuaternion<f64> {
    if quats.len() < 2 {
        // gyroflow: 少于 2 个四元数返回 identity（mod.rs:759）
        return quats
            .values()
            .next()
            .copied()
            .unwrap_or(UnitQuaternion::identity());
    }

    let first_ts = *quats.keys().next().unwrap();
    let last_ts = *quats.keys().next_back().unwrap();

    // gyroflow: .round() 四舍五入 + clamp 到 [first, last]（mod.rs:765）
    let lookup_ts = ts.round() as i64;
    let lookup_ts = lookup_ts.max(first_ts).min(last_ts);

    let before = quats.range(..=lookup_ts).next_back();
    let after = quats.range(lookup_ts..).next();

    match (before, after) {
        (Some((&t1, &q1)), Some((&t2, &q2))) => {
            if t1 == t2 {
                q1
            } else {
                let alpha = (lookup_ts - t1) as f64 / (t2 - t1) as f64;
                interpolate_rotation(&q1, &q2, alpha)
            }
        }
        (Some((_, &q)), None) | (None, Some((_, &q))) => q,
        _ => UnitQuaternion::identity(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nalgebra::Vector3;

    fn pose_track() -> TimeQuat {
        [(-10_000, -0.2), (0, 0.0), (10_000, 0.2)]
            .into_iter()
            .map(|(ts, angle)| {
                (
                    ts,
                    UnitQuaternion::from_axis_angle(&Vector3::y_axis(), angle),
                )
            })
            .collect()
    }

    fn transform(readout_ms: f64) -> FrameTransform {
        let poses = pose_track();
        let target = poses
            .keys()
            .map(|&ts| (ts, UnitQuaternion::identity()))
            .collect();
        compute_frame_transform(
            0,
            &poses,
            &target,
            4,
            3,
            4,
            3,
            (2.0, 2.0),
            (2.0, 1.5),
            [0.0; 4],
            1.0,
            readout_ms,
            1.0,
            None,
        )
    }

    #[test]
    fn decodes_gyroflow_readout_direction_and_axis() {
        let top_to_bottom = transform(10.0);
        let bottom_to_top = transform(-10.0);
        assert_eq!(top_to_bottom.kernel_params.matrix_count, 3);
        assert_eq!(top_to_bottom.kernel_params.r_limit, 0.0);
        for (forward, reverse) in top_to_bottom
            .matrices
            .iter()
            .zip(bottom_to_top.matrices.iter().rev())
        {
            for (a, b) in forward.iter().zip(reverse) {
                assert!((a - b).abs() < 1e-6);
            }
        }

        let left_to_right = transform(10_010.0);
        assert_eq!(left_to_right.kernel_params.matrix_count, 4);
        assert_eq!(left_to_right.kernel_params.r_limit, 1.0);
    }

    #[test]
    fn builds_transform_from_provider_corrections() {
        let corrections = [
            UnitQuaternion::from_euler_angles(0.4, -0.2, 0.35),
            UnitQuaternion::from_euler_angles(-0.7, 0.6, -0.15),
        ];
        let fov = 1.2;
        let transform = compute_frame_transform_from_corrections(
            &corrections,
            1920,
            1080,
            1280,
            720,
            (810.0, 794.0),
            (943.0, 523.0),
            [0.0; 4],
            fov,
            1.0,
            false,
            false,
        );
        assert_eq!(transform.kernel_params.matrix_count, 2);
        assert_eq!(transform.matrices.len(), 2);
        let camera = Matrix3::new(
            810.0 / fov,
            0.0,
            640.0,
            0.0,
            794.0 / fov,
            360.0,
            0.0,
            0.0,
            1.0,
        );
        let image_axes = Matrix3::from_diagonal(&Vector3::new(-1.0, 1.0, 1.0));
        for (correction, packed) in corrections.iter().zip(&transform.matrices) {
            let rotation = image_axes * correction.to_rotation_matrix().matrix() * image_axes;
            let inverse = Matrix3::from_row_slice(packed).cast::<f64>();
            assert!((camera * rotation * inverse - Matrix3::identity()).norm() < 1.0e-4);
        }
    }
}
