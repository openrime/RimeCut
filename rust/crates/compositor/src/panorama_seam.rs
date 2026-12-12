//! Seam-mask geometry only. Camera poses and source sampling stay unchanged.

/// Maximum element error for the final primary projection to count as identity.
pub const IDENTITY_TOLERANCE: f64 = 1e-6;

fn rotation_valid(m: &[f64]) -> bool {
    if m.len() != 9 || m.iter().any(|x| !x.is_finite()) {
        return false;
    }
    for a in 0..3 {
        for b in 0..3 {
            let dot: f64 = (0..3).map(|r| m[a * 3 + r] * m[b * 3 + r]).sum();
            if (dot - f64::from(a == b)).abs() > 1e-5 {
                return false;
            }
        }
    }
    let det = m[0] * (m[4] * m[8] - m[7] * m[5]) - m[3] * (m[1] * m[8] - m[7] * m[2])
        + m[6] * (m[1] * m[5] - m[4] * m[2]);
    (det - 1.0).abs() <= 1e-5
}

/// Column-major final camera matrices in the Public 102-float calibration ABI.
/// Returns normalize(a0-a1), the equal-optical-angle boundary in none space.
/// None means ineligible or degenerate: preserve the original stitcher.
pub fn optical_seam_normal(packed: &[f64]) -> Option<[f64; 3]> {
    if packed.len() < 102 || ![1.0, 2.0, 3.0].contains(&packed[0]) {
        return None;
    }
    let primary = &packed[38..47];
    let rear = &packed[47..56];
    if !rotation_valid(primary) || !rotation_valid(rear) {
        return None;
    }
    for (i, &value) in primary.iter().enumerate() {
        if (value - f64::from(i % 4 == 0)).abs() > IDENTITY_TOLERANCE {
            return None;
        }
    }
    // The third ROW of world-to-camera is the optical axis in world space.
    // Keep actual final primary values, including tolerated roundoff.
    let difference = [
        primary[2] - rear[2],
        primary[5] - rear[5],
        primary[8] - rear[8],
    ];
    let length = difference.iter().map(|v| v * v).sum::<f64>().sqrt();
    if length <= 1e-8 {
        return None;
    }
    Some(difference.map(|v| v / length))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packed(axis: [f64; 3], degrees: f64) -> Vec<f64> {
        let angle = degrees.to_radians();
        let (s, c) = angle.sin_cos();
        let [x, y, z] = axis;
        let t = 1.0 - c;
        let d = [
            c + x * x * t,
            y * x * t + z * s,
            z * x * t - y * s,
            x * y * t - z * s,
            c + y * y * t,
            z * y * t + x * s,
            x * z * t + y * s,
            y * z * t - x * s,
            c + z * z * t,
        ];
        let mut p = vec![0.0; 102];
        p[0] = 3.0;
        p[38..47].copy_from_slice(&[1., 0., 0., 0., 1., 0., 0., 0., 1.]);
        for i in 0..9 {
            p[47 + i] = d[i] * if i % 3 == 1 { 1.0 } else { -1.0 };
        }
        p
    }

    #[test]
    fn nominal_back_to_back_keeps_equator() {
        assert_eq!(
            optical_seam_normal(&packed([0., 1., 0.], 0.)),
            Some([0., 0., 1.])
        );
    }

    #[test]
    fn eligibility_uses_final_matrices_and_tolerates_float_roundoff() {
        let mut p = packed([0., 1., 0.], 5.);
        p[38] += IDENTITY_TOLERANCE * 0.5;
        assert!(optical_seam_normal(&p).is_some());
        p[38] = 1.0 + IDENTITY_TOLERANCE * 2.0;
        assert!(optical_seam_normal(&p).is_none());
        p[38] = 1.0;
        p[47] = f64::NAN;
        assert!(optical_seam_normal(&p).is_none());
        p[0] = 0.0;
        assert!(optical_seam_normal(&p).is_none());
    }

    #[test]
    fn combined_tilt_and_twist_bisects_actual_axes_not_full_pose() {
        let axis = [2.0 / 3.0, -1.0 / 3.0, 2.0 / 3.0];
        let p = packed(axis, 5.0);
        let normal = optical_seam_normal(&p).expect("valid rotations");
        let difference = [-p[49], -p[52], 1.0 - p[55]];
        let len = difference.iter().map(|v| v * v).sum::<f64>().sqrt();
        for i in 0..3 {
            assert!((normal[i] - difference[i] / len).abs() < 1e-12);
        }
        // Directions on the plane have equal dot products with both axes.
        let ray = [normal[2], 0., -normal[0]];
        let primary_z = ray[2];
        let rear_z = p[49] * ray[0] + p[52] * ray[1] + p[55] * ray[2];
        assert!((primary_z - rear_z).abs() < 1e-12);
        // This regression fails with the previous full-pose square root.
        let (s, c) = 2.5_f64.to_radians().sin_cos();
        let [x, y, z] = axis;
        let old = [
            x * z * (1. - c) - y * s,
            y * z * (1. - c) + x * s,
            c + z * z * (1. - c),
        ];
        assert!(normal.iter().zip(old).any(|(a, b)| (a - b).abs() > 1e-4));
    }

    #[test]
    fn camera_roll_keeps_the_same_optical_boundary() {
        let p = packed([0., 1., 0.], 5.);
        let mut rolled = p.clone();
        // Left multiplication by camera-local Rz changes rows 0/1, not row 2.
        let (s, c) = 4_f64.to_radians().sin_cos();
        for col in 0..3 {
            rolled[47 + col * 3] = c * p[47 + col * 3] - s * p[48 + col * 3];
            rolled[48 + col * 3] = s * p[47 + col * 3] + c * p[48 + col * 3];
        }
        assert_eq!(optical_seam_normal(&p), optical_seam_normal(&rolled));
        // Coincident axes have no unique equal-angle dividing plane.
        rolled[47..56].copy_from_slice(&p[38..47]);
        assert!(optical_seam_normal(&rolled).is_none());
    }

    #[test]
    fn five_degree_residual_fits_existing_common_band() {
        let normal = optical_seam_normal(&packed([0., 1., 0.], 5.)).expect("valid rotations");
        let seam_tilt = normal[2].acos().to_degrees();
        assert!((seam_tilt - 2.5).abs() < 1e-10);
        assert!(seam_tilt + 1.5 < 6.0);
    }
}
