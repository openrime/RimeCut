use media_telemetry_types::ImuSample;
use nalgebra::{UnitQuaternion, Vector3};

const GRAVITY: f64 = 9.80665;
const OPENING_ACCEL_TOLERANCE: f64 = 2.5;

pub fn mapped_accel(sample: &ImuSample) -> Vector3<f64> {
    Vector3::new(-sample.accel[1], sample.accel[0], sample.accel[2])
}

pub fn mapped_gyro(sample: &ImuSample) -> Vector3<f64> {
    Vector3::new(-sample.gyro[1], sample.gyro[0], sample.gyro[2]) * (std::f64::consts::PI / 180.0)
}

pub fn opening_gravity(imu_data: &[ImuSample]) -> Option<Vector3<f64>> {
    let accel = mapped_accel(imu_data.first()?);
    (accel.iter().all(|value| value.is_finite())
        && (accel.norm() - GRAVITY).abs() < OPENING_ACCEL_TOLERANCE)
        .then_some(accel)
}

pub fn initial_orientation(imu_data: &[ImuSample]) -> UnitQuaternion<f64> {
    opening_gravity(imu_data)
        .map(orientation_from_gravity)
        .unwrap_or_else(|| UnitQuaternion::from_euler_angles(std::f64::consts::FRAC_PI_2, 0.0, 0.0))
}

pub fn orientation_from_gravity(accel: Vector3<f64>) -> UnitQuaternion<f64> {
    let Some(direction) = accel.try_normalize(1e-9) else {
        return UnitQuaternion::identity();
    };
    UnitQuaternion::rotation_between(&direction, &Vector3::z()).unwrap_or_else(|| {
        UnitQuaternion::from_axis_angle(&Vector3::x_axis(), std::f64::consts::PI)
    })
}
