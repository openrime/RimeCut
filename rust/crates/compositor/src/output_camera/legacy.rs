use super::sphere_from_horizontal;

/// Convert the pre-H/e radial blend used by the last correction-based camera.
/// Its pinhole and stereographic branches share the same horizontal edge ray.
pub fn migrate_legacy_sphere_distortion(
    fov: f64,
    correction: f64,
    aspect: f64,
) -> Result<f64, &'static str> {
    if !(0.0..=1.0).contains(&correction) {
        return Err("legacy panorama correction must be between 0 and 1");
    }
    sphere_from_horizontal(fov, 1.0, aspect)?;
    let half = fov.to_radians() * 0.5;
    let transition = ((fov - 150.0) / 25.0).clamp(0.0, 1.0);
    let blend = correction * (1.0 - transition * transition * (3.0 - 2.0 * transition));
    if blend == 0.0 {
        return Ok(1.0);
    }
    if blend == 1.0 {
        return Ok(0.0);
    }

    let stereo = (half * 0.5).tan();
    let pinhole = half.tan();
    let samples = [
        [0.5, 0.5],
        [0.75, 0.5],
        [0.5, 0.75],
        [0.5, 1.0],
        [0.85, 0.85],
        [1.0, 1.0],
    ];
    let targets = samples.map(|[u, v]| {
        let radius = (2.0_f64 * u - 1.0).hypot((2.0 * v - 1.0) / aspect);
        let p = pinhole * radius;
        2.0 * ((1.0 - blend) * stereo * radius + blend * p / (p.hypot(1.0) + 1.0)).atan()
    });
    let error = |distortion| {
        let Ok(camera) = sphere_from_horizontal(fov, distortion, aspect) else {
            return f64::INFINITY;
        };
        samples
            .iter()
            .zip(targets)
            .map(|(&[u, v], target)| {
                camera.direction(u, v).map_or(f64::INFINITY, |[x, y, z]| {
                    (x.hypot(y).atan2(z) - target).powi(2)
                })
            })
            .sum::<f64>()
    };
    // Search only the finite half of the new camera's mathematical domain.
    let min = (half.sin() / 89.75_f64.to_radians().tan() - half.cos()).max(0.0);
    let (mut lo, mut hi) = (min, 1.0);
    for _ in 0..24 {
        let a = lo + (hi - lo) / 3.0;
        let b = hi - (hi - lo) / 3.0;
        if error(a) < error(b) {
            hi = b;
        } else {
            lo = a;
        }
    }
    let best = (lo + hi) * 0.5;
    sphere_from_horizontal(fov, best, aspect)?;
    Ok(best)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_panorama_preserves_horizontal_coverage() {
        assert_eq!(
            migrate_legacy_sphere_distortion(120.0, 1.0, 16.0 / 9.0),
            Ok(0.0)
        );
        assert_eq!(
            migrate_legacy_sphere_distortion(304.0, 1.0, 16.0 / 9.0),
            Ok(1.0)
        );
        assert_eq!(migrate_legacy_sphere_distortion(120.0, 0.0, 1.0), Ok(1.0));
        let aspect = 9.0 / 16.0;
        let distortion = migrate_legacy_sphere_distortion(120.0, 0.5, aspect).unwrap();
        let camera = sphere_from_horizontal(120.0, distortion, aspect).unwrap();
        assert!((camera.coverage().unwrap()[0] - 120.0).abs() < 1e-7);
        let legacy_angle = |u: f64, v: f64| {
            let r = (2.0 * u - 1.0).hypot((2.0 * v - 1.0) / aspect);
            let p = 60.0_f64.to_radians().tan() * r;
            2.0 * (0.5 * 30.0_f64.to_radians().tan() * r + 0.5 * p / (p.hypot(1.0) + 1.0)).atan()
        };
        let squared_error = |camera: super::super::UnifiedSphereCamera| {
            [
                (0.75, 0.5),
                (0.5, 0.75),
                (0.5, 1.0),
                (0.85, 0.85),
                (1.0, 1.0),
            ]
            .into_iter()
            .map(|(u, v)| {
                let [x, y, z] = camera.direction(u, v).unwrap();
                (x.hypot(y).atan2(z) - legacy_angle(u, v)).powi(2)
            })
            .sum::<f64>()
        };
        assert!(
            squared_error(camera)
                < squared_error(sphere_from_horizontal(120.0, 0.5, aspect).unwrap())
        );
        assert!(migrate_legacy_sphere_distortion(120.0, f64::NAN, 1.0).is_err());
    }
}
