pub mod gravity_observation;
pub mod prefilter;
pub mod simple_gyro;

use media_telemetry_types::ImuSample;

pub fn ordered_finite_gyro_samples(imu_data: &[ImuSample]) -> impl Iterator<Item = &ImuSample> {
    let mut previous = None;
    imu_data.iter().filter(move |sample| {
        if previous.is_some_and(|time| sample.timestamp_us <= time)
            || sample.gyro.iter().any(|component| !component.is_finite())
        {
            return false;
        }
        previous = Some(sample.timestamp_us);
        true
    })
}

/// A gap longer than four nominal packet periods separates recording spans.
pub fn imu_gap_limit_us(mut timestamps: impl Iterator<Item = i64>) -> Option<u64> {
    let mut previous = timestamps.next()?;
    let mut intervals: Vec<_> = timestamps
        .map(|timestamp| {
            let interval = timestamp.abs_diff(previous);
            previous = timestamp;
            interval
        })
        .collect();
    let middle = intervals.len().checked_sub(1)? / 2;
    let (_, median, _) = intervals.select_nth_unstable(middle);
    Some(median.saturating_mul(4))
}
