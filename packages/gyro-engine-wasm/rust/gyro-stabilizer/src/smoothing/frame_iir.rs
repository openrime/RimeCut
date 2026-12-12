use crate::frame_transform::interpolate_quat;
use crate::types::{interpolate_rotation, Quat64, TimeQuat};

/// Normalized correction in a conservative, direction-dependent flat-view envelope.
/// These are perceptual limits, not a lens-specific guarantee of border coverage.
fn flat_distance(cur: &Quat64, target: &Quat64) -> f64 {
    let (pitch, yaw, roll) = (cur.inverse() * target).euler_angles();
    (pitch.to_degrees() / 12.0)
        .hypot(yaw.to_degrees() / 14.5)
        .hypot(roll.to_degrees() / 18.5)
}

fn follow_flat(prev: Quat64, cur: Quat64, dt: f64, strength: f64, reference: &mut f64) -> Quat64 {
    if strength == 0.0 {
        return cur;
    }
    let intervals = dt * 30.0;
    let ceiling = 0.999999 * strength;
    let probe = interpolate_rotation(&cur, &prev, reference.powf(intervals));
    let distance = flat_distance(&cur, &probe);
    *reference = if distance > 1.0 {
        *reference * distance.powf(-0.125 / intervals)
    } else {
        *reference * 1.05_f64.powf(intervals)
    }
    .clamp(0.2 * strength, ceiling);
    let target = interpolate_rotation(&cur, &prev, reference.powf(intervals));
    if flat_distance(&cur, &target) <= 1.0 {
        return target;
    }
    let (mut low, mut high) = (0.0, 1.0);
    for _ in 0..16 {
        let mid = (low + high) * 0.5;
        if flat_distance(&cur, &interpolate_rotation(&cur, &target, mid)) <= 1.0 {
            low = mid;
        } else {
            high = mid;
        }
    }
    interpolate_rotation(&cur, &target, low)
}

/// Pick the continuous rotation branch as the source overtakes the follower.
fn follow_panorama(
    prev: Quat64,
    cur: Quat64,
    dt: f64,
    strength: f64,
    residual: &mut nalgebra::Vector3<f64>,
) -> Quat64 {
    let principal = (prev.inverse() * cur).scaled_axis();
    let axis = principal
        .try_normalize(1e-10)
        .or_else(|| residual.try_normalize(1e-10));
    let error = axis.map_or(principal, |axis| {
        let turns = ((residual.dot(&axis) - principal.dot(&axis)) / std::f64::consts::TAU).round();
        principal + axis * (turns * std::f64::consts::TAU)
    });
    let retention = (-dt / (2.5 * strength)).exp();
    *residual = error * retention;
    prev * Quat64::from_scaled_axis(error * (1.0 - retention))
}

/// Frame centers are expressed on the fused track's local clock. Keep the original
/// sample times for rolling-shutter queries and never step through empty IMU gaps.
pub(crate) fn targets(
    src: &TimeQuat,
    recorded_centers: &[i64],
    period: f64,
    origin: f64,
    strength: f64,
    pano: bool,
) -> TimeQuat {
    if src.len() < 2 || strength == 0.0 {
        return src.clone();
    }
    let recorded = !recorded_centers.is_empty();
    let frame_center = |i: i64| {
        if recorded {
            recorded_centers.get(i as usize).copied()
        } else {
            Some((origin + i as f64 * period).round() as i64)
        }
    };
    let mut output = TimeQuat::new();
    let mut samples = src.keys().copied().peekable();
    while let Some(start) = samples.next() {
        let mut end = start;
        while let Some(time) = samples.next_if(|&t| t.abs_diff(end) <= 500_000) {
            end = time;
        }
        let mut next_index = if recorded {
            recorded_centers.partition_point(|&t| t < start) as i64
        } else {
            (((start as f64 - origin) / period).ceil() as i64).max(0)
        };
        let mut centers = TimeQuat::new();
        let mut reference = 0.999999 * strength;
        let mut residual = nalgebra::Vector3::zeros();
        let mut prev = None;
        while let Some(center) = frame_center(next_index).filter(|&center| center <= end) {
            let cur = interpolate_quat(src, center as f64);
            let target = match prev {
                Some((last, q)) if pano => follow_panorama(
                    q,
                    cur,
                    (center - last) as f64 * 1e-6,
                    strength,
                    &mut residual,
                ),
                Some((last, q)) => follow_flat(
                    q,
                    cur,
                    (center - last) as f64 * 1e-6,
                    strength,
                    &mut reference,
                ),
                None => cur,
            };
            centers.insert(center, target);
            prev = Some((center, target));
            next_index += 1;
        }
        output.extend(src.range(start..=end).map(|(&ts, &raw)| {
            let target = if centers.is_empty() {
                raw
            } else {
                interpolate_quat(&centers, ts as f64)
            };
            (ts, target)
        }));
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use nalgebra::Vector3;
    fn yaw(deg: f64) -> Quat64 {
        Quat64::from_axis_angle(&Vector3::y_axis(), deg.to_radians())
    }

    #[test]
    fn recorded_and_nominal_clocks_match_independent_continuous_segments() {
        // Include a one-sample segment and a short segment with no frame centers.
        let times = [
            [0, 10000, 20000, 30000].as_slice(),
            &[611000],
            &[1211000, 1212000],
            &[2010000, 2020000, 2030000, 2040000, 2050000],
        ];
        let recorded = [0, 20000, 2015000, 2045000];
        let src: TimeQuat = times
            .iter()
            .enumerate()
            .flat_map(|(segment, ts)| {
                ts.iter()
                    .enumerate()
                    .map(move |(i, &t)| (t, yaw((30 * segment + i * 4) as f64)))
            })
            .collect();
        for pano in [false, true] {
            for clock in [&recorded[..], &[]] {
                let joined = targets(&src, clock, 33333., 0., 0.8, pano);
                for ts in times {
                    let part: TimeQuat = ts.iter().map(|&t| (t, src[&t])).collect();
                    let expected = targets(&part, clock, 33333., 0., 0.8, pano);
                    for &t in ts {
                        assert!(
                            joined[&t].angle_to(&expected[&t]) < 1e-10,
                            "unexpected pose at {t} (pano={pano}, recorded={})",
                            !clock.is_empty()
                        );
                    }
                }
            }
        }
    }
    #[test]
    fn flat_pulls_back_and_panorama_can_exceed_the_flat_envelope() {
        let cur = yaw(75.0);
        let flat = follow_flat(yaw(0.), cur, 1. / 30., 1., &mut 0.999999);
        let pano = follow_panorama(yaw(0.), cur, 1. / 30., 1., &mut Vector3::zeros());
        assert!(flat_distance(&cur, &flat) <= 1.);
        assert!(pano.angle_to(&cur).to_degrees() > 70.);
        assert!(pano.angle_to(&yaw(0.)) > 0.);
    }
    #[test]
    fn recorded_centers_drive_the_follower_even_when_nominal_fps_differs() {
        let src: TimeQuat = (0..201).map(|i| (i * 1000, yaw(i as f64 * 0.4))).collect();
        let stamps = [0, 21000, 59000, 104000, 145000, 199000];
        let actual = targets(&src, &stamps, 33333., 0., 1., false);
        let mut prev = yaw(0.);
        let mut reference = 0.999999;
        for pair in stamps.windows(2) {
            prev = follow_flat(
                prev,
                src[&pair[1]],
                (pair[1] - pair[0]) as f64 * 1e-6,
                1.,
                &mut reference,
            );
            assert!(actual[&pair[1]].angle_to(&prev) < 1e-9);
        }
    }
    #[test]
    fn continuous_pan_keeps_turning_forward_past_a_half_turn_of_lag() {
        let mut target = yaw(0.);
        let mut remaining = Vector3::zeros();
        for i in 1..360 {
            let next =
                follow_panorama(target, yaw(3. * f64::from(i)), 1. / 30., 1., &mut remaining);
            let step = (target.inverse() * next).scaled_axis().y.to_degrees();
            assert!(step > 0. && step < 3.001);
            target = next;
        }
        assert!(remaining.norm() > std::f64::consts::PI);
    }

    #[test]
    fn panorama_response_uses_elapsed_time_and_preserves_static_poses() {
        let cur = yaw(60.);
        let simulate = |fps: u32| {
            (0..fps).fold(yaw(0.), |q, _| {
                follow_panorama(q, cur, 1. / f64::from(fps), 1., &mut Vector3::zeros())
            })
        };
        assert!(simulate(30).angle_to(&simulate(60)) < 1e-10);
        let src: TimeQuat = (0..100).map(|i| (i * 1042, cur)).collect();
        for pano in [false, true] {
            let out = targets(&src, &[], 1e6 / 29.97, -3200., 1., pano);
            assert!(out.keys().eq(src.keys()));
            assert!(out.values().all(|q| q.angle_to(&cur) < 1e-10));
        }
    }
}
