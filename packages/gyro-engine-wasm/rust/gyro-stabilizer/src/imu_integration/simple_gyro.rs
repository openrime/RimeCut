use super::gravity_observation::{initial_orientation, mapped_gyro};
use crate::types::TimeQuat;
use media_telemetry_types::ImuSample;
use nalgebra::{Quaternion, UnitQuaternion};

pub fn integrate_simple_gyro(imu_data: &[ImuSample]) -> TimeQuat {
    let mut result = TimeQuat::new();
    let Some(first) = imu_data.first() else {
        return result;
    };

    let mut orientation = initial_orientation(imu_data);
    result.insert(first.timestamp_us, orientation);
    let mut previous_timestamp = first.timestamp_us;

    for sample in imu_data.iter().skip(1) {
        let dt = (sample.timestamp_us - previous_timestamp) as f64 / 1_000_000.0;
        previous_timestamp = sample.timestamp_us;
        if dt <= 0.0 || !dt.is_finite() {
            continue;
        }

        let delta = UnitQuaternion::from_scaled_axis(mapped_gyro(sample) * dt);
        orientation = UnitQuaternion::from_quaternion(Quaternion::from(
            orientation.into_inner() * delta.into_inner(),
        ));
        result.insert(sample.timestamp_us, orientation);
    }

    result
}
