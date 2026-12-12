use nalgebra::UnitQuaternion;
use std::collections::BTreeMap;

pub type Quat64 = UnitQuaternion<f64>;
pub type TimeQuat = BTreeMap<i64, Quat64>;

pub fn interpolate_rotation(from: &Quat64, to: &Quat64, fraction: f64) -> Quat64 {
    let from = from.into_inner();
    let to = to.into_inner();
    let dot = from.coords.dot(&to.coords);
    let target = if dot < 0.0 { -to } else { to };
    let cosine = dot.abs();
    // The angular error of normalized linear interpolation here is below 1e-11 rad.
    // It also preserves small rotations after the dot product has rounded to one.
    if cosine >= 1.0 - 1.0e-7 {
        return Quat64::new_normalize(from * (1.0 - fraction) + target * fraction);
    }
    // Split the target into components parallel and perpendicular to the start.
    let (step_sine, step_cosine) = (fraction * cosine.acos()).sin_cos();
    let target_weight = step_sine / (1.0 - cosine * cosine).sqrt();
    Quat64::new_unchecked(from * (step_cosine - cosine * target_weight) + target * target_weight)
}

#[repr(C, packed(4))]
pub struct KernelParams {
    pub width: i32,
    pub height: i32,
    pub output_width: i32,
    pub output_height: i32,
    pub f: [f32; 2],
    pub c: [f32; 2],
    pub k: [f32; 4],
    pub fov: f32,
    pub r_limit: f32,
    pub lens_correction: f32,
    pub matrix_count: i32,
}

pub struct FrameTransform {
    pub matrices: Vec<[f32; 9]>,
    pub kernel_params: KernelParams,
    pub fov: f64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use nalgebra::Vector3;

    #[test]
    fn interpolation_uses_the_short_arc_and_preserves_unit_length() {
        let start = Quat64::from_euler_angles(0.4, 0.2, -0.1);
        let axis = Vector3::y_axis();
        for angle in [1e-4, 2e-3, std::f64::consts::PI - 1e-12] {
            let end = start * Quat64::from_axis_angle(&axis, angle);
            let negated = Quat64::new_unchecked(-end.into_inner());
            for fraction in [0.0, 0.25, 0.75, 1.0] {
                let expected = start * Quat64::from_axis_angle(&axis, angle * fraction);
                let actual = interpolate_rotation(&start, &negated, fraction);
                assert!(actual.angle_to(&expected) < 1e-11);
                assert!((actual.as_ref().norm_squared() - 1.0).abs() < 1e-12);
            }
        }
    }
}
