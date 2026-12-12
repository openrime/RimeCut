use media_telemetry_types::ImuSample;

pub const GYRO_CUTOFF_HZ: f64 = 50.0;
pub const ACCEL_CUTOFF_HZ: f64 = 30.0;

/// Zero-phase motion filtering before integrating the gyroscope.
pub fn prefilter_motion(imu_data: &[ImuSample]) -> Vec<ImuSample> {
    let mut motion = imu_data.to_vec();
    lowpass_forward_backward(&mut motion, GYRO_CUTOFF_HZ, true, false);
    lowpass_forward_backward(&mut motion, ACCEL_CUTOFF_HZ, false, true);

    motion
}

pub fn lowpass_forward_backward(
    samples: &mut [ImuSample],
    cutoff_hz: f64,
    gyro: bool,
    accel: bool,
) {
    if samples.len() < 3 {
        return;
    }
    let duration_s =
        (samples[samples.len() - 1].timestamp_us - samples[0].timestamp_us) as f64 / 1_000_000.0;
    if duration_s <= 0.0 {
        return;
    }
    let sample_rate = (samples.len() - 1) as f64 / duration_s;
    let cutoff_hz = cutoff_hz.min(sample_rate * 0.4);
    if !sample_rate.is_finite() || cutoff_hz <= 0.0 {
        return;
    }

    // Compensate the two-pass Butterworth attenuation so the combined -3 dB
    // point remains at the requested cutoff.
    let design_hz = cutoff_hz * (2.0_f64.sqrt() - 1.0).powf(-0.25);
    let omega = std::f64::consts::TAU * design_hz.min(sample_rate * 0.45) / sample_rate;
    let alpha = omega.sin() / (2.0 * std::f64::consts::FRAC_1_SQRT_2);
    let scale = 1.0 / (1.0 + alpha);
    let b = [
        (1.0 - omega.cos()) * 0.5 * scale,
        (1.0 - omega.cos()) * scale,
        (1.0 - omega.cos()) * 0.5 * scale,
    ];
    let a = [-2.0 * omega.cos() * scale, (1.0 - alpha) * scale];
    let run = |forward: bool, samples: &mut [ImuSample]| {
        let endpoint = if forward {
            samples.first()
        } else {
            samples.last()
        }
        .unwrap();
        let steady: [[f64; 2]; 6] = std::array::from_fn(|axis| {
            let value = if axis < 3 {
                endpoint.gyro[axis]
            } else {
                endpoint.accel[axis - 3]
            };
            [value * (1.0 - b[0]), value * (b[2] - a[1])]
        });
        let mut state = steady;
        let mut apply = |sample: &mut ImuSample| {
            for (axis, value) in sample
                .gyro
                .iter_mut()
                .chain(sample.accel.iter_mut())
                .enumerate()
            {
                if (axis < 3 && !gyro) || (axis >= 3 && !accel) {
                    continue;
                }
                let output = b[0] * *value + state[axis][0];
                state[axis][0] = b[1] * *value - a[0] * output + state[axis][1];
                state[axis][1] = b[2] * *value - a[1] * output;
                *value = output;
            }
        };
        if forward {
            samples.iter_mut().for_each(&mut apply);
        } else {
            samples.iter_mut().rev().for_each(&mut apply);
        }
    };
    run(true, samples);
    run(false, samples);
}
