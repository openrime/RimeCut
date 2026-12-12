use crate::types::TimeQuat;
use nalgebra::{Rotation3, UnitQuaternion, Vector3};

pub fn smooth_fixed(quats: &TimeQuat, roll_deg: f64, pitch_deg: f64, yaw_deg: f64) -> TimeQuat {
    if quats.is_empty() {
        return quats.clone();
    }

    let target = quat_from_rpy(roll_deg, pitch_deg, yaw_deg);

    quats.keys().map(|&ts| (ts, target)).collect()
}

pub fn quat_from_rpy(roll_deg: f64, pitch_deg: f64, yaw_deg: f64) -> UnitQuaternion<f64> {
    let deg2rad = std::f64::consts::PI / 180.0;
    let rot_x = Rotation3::from_axis_angle(&Vector3::x_axis(), pitch_deg * deg2rad);
    let rot_y = Rotation3::from_axis_angle(&Vector3::y_axis(), (roll_deg + 90.0) * deg2rad);
    let rot_z = Rotation3::from_axis_angle(&Vector3::z_axis(), yaw_deg * deg2rad);
    let correction = Rotation3::from_axis_angle(&Vector3::z_axis(), 90.0 * deg2rad)
        * Rotation3::from_axis_angle(&Vector3::y_axis(), 90.0 * deg2rad);
    UnitQuaternion::from_rotation_matrix(&(rot_z * rot_x * rot_y * correction))
}
