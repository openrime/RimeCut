use compositor::output_camera::{
    UnifiedSphereCamera, clamp_sphere_horizontal, sphere_camera_metrics, sphere_from_horizontal,
    zoom_sphere_horizontal,
};

fn h(angle: f64, e: f64) -> f64 {
    UnifiedSphereCamera {
        view_fov: angle,
        distortion: e,
        aspect: 1.0,
    }
    .coverage()
    .unwrap()[0]
}
#[test]
fn authored_horizontal_fov_is_aspect_independent_and_v_is_derived() {
    for aspect in [9.0 / 16.0, 1.0, 16.0 / 9.0, 4.0] {
        for e in [0.0, 0.25, 0.5, 0.75, 1.0] {
            for b in [1.0, 20.0, 60.0, 120.0, 175.0, 179.5] {
                let fov = h(b, e);
                let lens = sphere_from_horizontal(fov, e, aspect).unwrap();
                assert!((lens.coverage().unwrap()[0] - fov).abs() < 1e-8);
                for (u, v) in [(0.0, 0.0), (1.0, 1.0), (0.5, 0.5), (0.1, 0.8)] {
                    let ray = lens.direction(u, v).unwrap();
                    let uv = lens.point(ray).unwrap();
                    assert!((uv[0] - u).abs() < 1e-6 && (uv[1] - v).abs() < 1e-6);
                }
            }
        }
    }
    assert!((sphere_camera_metrics(120.0, 0.5, 16.0 / 9.0).unwrap()[0] - 51.945065).abs() < 1e-5);
}
#[test]
fn pinhole_stereo_and_observed_dji_endpoint_remain_geometrically_equivalent() {
    for (v, e, observed) in [
        (138.0, 1.0, 311.3),
        (90.0, 0.5, 173.0),
        (30.0, 0.25, 63.3),
        (150.0, 0.0, 162.9),
    ] {
        let old = UnifiedSphereCamera {
            view_fov: v,
            distortion: e,
            aspect: 16.0 / 9.0,
        };
        let fov = old.coverage().unwrap()[0];
        assert!((fov - observed).abs() < 0.051);
        let new = sphere_from_horizontal(fov, e, 16.0 / 9.0).unwrap();
        assert!((new.view_fov - v).abs() < 1e-9);
        assert_eq!(old.direction(0.5, 0.5), new.direction(0.5, 0.5));
    }
}
fn measured_h(v: f64, e: f64, aspect: f64) -> f64 {
    UnifiedSphereCamera {
        view_fov: v,
        distortion: e,
        aspect,
    }
    .coverage()
    .unwrap()[0]
}
#[test]
fn automatic_zoom_retraces_single_channel_saturation_in_both_directions() {
    for aspect in [9.0 / 16.0, 1.0, 16.0 / 9.0] {
        for (v, e, delta) in [
            (140.0, 1.0, 0.05),
            (148.0, 0.3, 0.05),
            (21.0, 0.8, -0.05),
            (50.0, 0.0, -0.05),
        ] {
            let start = [measured_h(v, e, aspect), e];
            let next = zoom_sphere_horizontal(start[0], start[1], aspect, delta, None).unwrap();
            let back =
                zoom_sphere_horizontal(next[0], next[1], aspect, -delta, Some([next[2], next[3]]))
                    .unwrap();
            assert!((back[0] - start[0]).abs() < 1e-7 && (back[1] - start[1]).abs() < 1e-9);
        }
        let start = measured_h(60.0, 0.6, aspect);
        let mut state = zoom_sphere_horizontal(start, 0.6, aspect, 0.0, None).unwrap();
        let mut history = vec![state];
        for _ in 0..10 {
            state = zoom_sphere_horizontal(
                state[0],
                state[1],
                aspect,
                0.05,
                Some([state[2], state[3]]),
            )
            .unwrap();
            history.push(state);
        }
        for old in history.iter().rev().skip(1) {
            state = zoom_sphere_horizontal(
                state[0],
                state[1],
                aspect,
                -0.05,
                Some([state[2], state[3]]),
            )
            .unwrap();
            assert!((old[0] - state[0]).abs() < 1e-7 && (old[1] - state[1]).abs() < 1e-9);
        }
    }
}
#[test]
fn measured_dji_defaults_and_complete_wheel_endpoints_bound_new_zoom() {
    let aspect = 16.0 / 9.0;
    for (v, e, observed) in [
        (138.0, 1.0, 311.3),
        (78.0, 0.5, 158.9),
        (60.0, 0.6, 142.4),
        (80.0, 0.2, 131.5),
    ] {
        let start = measured_h(v, e, aspect);
        assert!((start - observed).abs() < 0.051);
        let upper = zoom_sphere_horizontal(start, e, aspect, 100.0, None).unwrap();
        let lower = zoom_sphere_horizontal(start, e, aspect, -100.0, None).unwrap();
        assert!((upper[0] - 325.7152554754692).abs() < 1e-8 && upper[1] == 1.0);
        assert!((lower[0] - 34.809305580048).abs() < 1e-8 && lower[1] == 0.0);
        let repeated = zoom_sphere_horizontal(
            upper[0],
            upper[1],
            aspect,
            100.0,
            Some([upper[2], upper[3]]),
        )
        .unwrap();
        let reverse = zoom_sphere_horizontal(
            repeated[0],
            repeated[1],
            aspect,
            -0.01,
            Some([upper[2], upper[3]]),
        )
        .unwrap();
        assert!(reverse[0] < upper[0]);
    }
    let manual = zoom_sphere_horizontal(100.0, 0.2, aspect, 0.01, Some([120.0, 0.5])).unwrap();
    assert_eq!([manual[2], manual[3]], [100.0, 0.2]);
    assert!(sphere_from_horizontal(300.0, 0.0, 1.0).is_err());
    assert!(sphere_from_horizontal(f64::NAN, 0.5, 1.0).is_err());
}
#[test]
fn saved_cameras_outside_authoring_limits_recover_continuously_without_outward_growth() {
    let aspect = 16.0 / 9.0;
    for (h, e, inward) in [(359.0, 1.0, -0.01), (1.0, 0.0, 0.01)] {
        let unchanged = zoom_sphere_horizontal(h, e, aspect, -inward, None).unwrap();
        assert!((unchanged[0] - h).abs() < 1e-8 && (unchanged[1] - e).abs() < 1e-10);
        let next = zoom_sphere_horizontal(h, e, aspect, inward, None).unwrap();
        let old_v = sphere_from_horizontal(h, e, aspect).unwrap().view_fov;
        let new_v = sphere_from_horizontal(next[0], next[1], aspect)
            .unwrap()
            .view_fov;
        assert!((new_v - old_v - 130.0 * inward).abs() < 1e-7);
        let back = zoom_sphere_horizontal(next[0], next[1], aspect, -inward, Some([h, e])).unwrap();
        assert!((back[0] - h).abs() < 1e-7 && (back[1] - e).abs() < 1e-9);
    }
}
#[test]
fn slider_scale_is_fixed_and_editable_intervals_remain_separate() {
    let aspect = 16.0 / 9.0;
    let first = sphere_camera_metrics(120.0, 0.0, aspect).unwrap();
    for e in [0.2, 0.6, 1.0] {
        let next = sphere_camera_metrics(120.0, e, aspect).unwrap();
        assert_eq!([first[6], first[7]], [next[6], next[7]]);
        assert_ne!([first[1], first[2]], [next[1], next[2]]);
    }
    let upper = sphere_camera_metrics(325.7152554754692, 1.0, aspect).unwrap();
    assert!((upper[3] - 1.0).abs() < 1e-9 && upper[4] == 1.0);
    let old = sphere_camera_metrics(359.0, 1.0, aspect).unwrap();
    assert!(old[3] > old[4]);
    assert!(old[0] > 150.0); // Rendering/metrics never rewrites this saved camera.
}
#[test]
fn reveal_retreat_h_e_curves_are_valid_for_all_frames_and_output_aspects() {
    for aspect in [9.0 / 16.0, 1.0, 16.0 / 9.0] {
        for frame in 0..=1000 {
            let t = frame as f64 / 1000.0;
            let (fov, e) = (
                311.26221411633003 + (142.39687295379153 - 311.26221411633003) * t,
                1.0 - 0.4 * t,
            );
            assert!(sphere_from_horizontal(fov, e, aspect).is_ok());
        }
    }
}

#[test]
fn clamp_sphere_horizontal_preserves_valid_cameras_and_recovers_out_of_domain_keyframes() {
    // Reject non-finite values.
    assert!(clamp_sphere_horizontal(f64::NAN, 0.5).is_err());
    assert!(clamp_sphere_horizontal(120.0, f64::INFINITY).is_err());

    // Valid cameras are returned bit-for-bit unchanged.
    for (fov, e) in [
        (1.0, 0.0),
        (142.39687295379153, 0.6),
        (158.92128505387845, 0.5),
        (131.45258319794377, 0.2),
        (311.26221411633003, 1.0),
        (359.0, 1.0),
    ] {
        let clamped = clamp_sphere_horizontal(fov, e).unwrap();
        assert_eq!(clamped[0].to_bits(), fov.to_bits());
        assert_eq!(clamped[1].to_bits(), e.to_bits());
    }

    // Out-of-domain animated pairs (e.g. little-planet HFOV with zero/low static
    // distortion, linear interpolation across cos(H/2)+e <= 0, or bezier overshoot)
    // preserve the clamped HFOV and project cleanly across output aspects.
    for aspect in [9.0 / 16.0, 3.0 / 4.0, 1.0, 16.0 / 9.0, 2.0] {
        for (fov, e) in [
            (311.26221411633003, 0.0),
            (311.26221411633003, 0.6),
            (326.2, 0.9),
            (359.0, 0.0),
            (380.0, 0.2),
            (-15.0, -0.3),
            (0.2, 1.2),
            (250.0, 0.1),
        ] {
            let [clamped_fov, clamped_e] = clamp_sphere_horizontal(fov, e).unwrap();
            assert!((clamped_fov - fov.clamp(1.0, 359.0)).abs() < 1e-12);
            let lens = sphere_from_horizontal(clamped_fov, clamped_e, aspect).unwrap();
            assert!((lens.coverage().unwrap()[0] - clamped_fov).abs() < 1e-7);
            assert!(sphere_camera_metrics(clamped_fov, clamped_e, aspect).is_ok());
        }
    }
}
