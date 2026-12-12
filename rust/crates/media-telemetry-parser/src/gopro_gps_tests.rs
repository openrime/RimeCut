// SPDX-License-Identifier: MIT OR Apache-2.0
// Wire cases adapted from caozisheng/telemetry-parser; see ../UPSTREAM.md.

use crate::{extract_gps, parse_gpmf_strm_tag_maps, parse_raw_gpmf};
use media_telemetry_types::GpsPoint;

fn klv(key: &[u8; 4], ty: u8, size: u8, repeat: u16, data: &[u8]) -> Vec<u8> {
    let mut out = key.to_vec();
    out.extend([ty, size]);
    out.extend(repeat.to_be_bytes());
    out.extend(data);
    while out.len() % 4 != 0 {
        out.push(0);
    }
    out
}

fn ints(key: &[u8; 4], size: u8, repeat: u16, data: &[i32]) -> Vec<u8> {
    klv(
        key,
        b'l',
        size,
        repeat,
        &data
            .iter()
            .flat_map(|v| v.to_be_bytes())
            .collect::<Vec<_>>(),
    )
}

fn container(body: &[u8]) -> Vec<u8> {
    let strm = klv(b"STRM", 0, 1, body.len() as u16, body);
    klv(b"DEVC", 0, 1, strm.len() as u16, &strm)
}

fn wire(
    gps9: bool,
    custom: bool,
    rows: usize,
    fix: i32,
    frame: Option<u32>,
    scale: bool,
    utc: bool,
) -> Vec<u8> {
    let mut body = Vec::new();
    if scale {
        let scales = if gps9 {
            vec![10000000, 10000000, 1000, 1000, 1000, 1, 1000, 100, 1]
        } else {
            vec![10000000, 10000000, 1000, 1000, 1000]
        };
        body.extend(ints(b"SCAL", 4, scales.len() as u16, &scales));
    }
    if let Some(frame) = frame {
        body.extend(klv(b"GPSF", b'L', 4, 1, &frame.to_be_bytes()));
    }
    if utc {
        body.extend(klv(b"GPSU", b'U', 16, 1, b"231114120000.000"));
    }
    if custom {
        body.extend(klv(b"TYPE", b'c', 1, 9, b"lllllLLSS"));
    }
    let mut bytes = Vec::new();
    for i in 0..rows {
        for v in [377749000i32, -1224194000, 10500, 5000, 5200] {
            bytes.extend(v.to_be_bytes());
        }
        if gps9 {
            bytes.extend(8718u32.to_be_bytes());
            bytes.extend((44800000u32 + i as u32 * 100).to_be_bytes());
            if custom {
                bytes.extend(100u16.to_be_bytes());
                bytes.extend((fix as u16).to_be_bytes());
            } else {
                bytes.extend(100i32.to_be_bytes());
                bytes.extend(fix.to_be_bytes());
            }
        }
    }
    body.extend(klv(
        if gps9 { b"GPS9" } else { b"GPS5" },
        if custom { b'?' } else { b'l' },
        if custom {
            32
        } else if gps9 {
            36
        } else {
            20
        },
        rows as u16,
        &bytes,
    ));
    container(&body)
}

// Exercise the full upstream Input path and per-STRM extension boundary using
// the same wire bytes. The detection metadata must not duplicate the first GPS packet.
fn parse_both(data: &[u8]) -> Vec<GpsPoint> {
    let full = parse_raw_gpmf(data)
        .expect("upstream raw GPMF parse")
        .gps_track;
    let mut streams = Vec::new();
    for map in parse_gpmf_strm_tag_maps(data) {
        extract_gps(&map, &mut streams);
    }
    assert_eq!(
        serde_json::to_value(&full).unwrap(),
        serde_json::to_value(&streams).unwrap(),
        "full input and STRM must agree"
    );
    full
}

#[test]
fn gps9_wire_dispatch_preserves_public_units_time_and_dop() {
    for custom in [false, true] {
        for rows in [1, 3] {
            let points = parse_both(&wire(true, custom, rows, 3, None, true, false));
            assert_eq!(points.len(), rows);
            assert!((points[0].lat - 37.7749).abs() < 1e-8);
            assert!((points[0].lon + 122.4194).abs() < 1e-8);
            assert_eq!(points[0].alt, 10.5);
            assert_eq!(points[0].speed, Some(5.0));
            assert_eq!(points[0].timestamp_us, 1_699_964_800_000_000);
            assert_eq!(points[0].dop, Some(1.0));
            assert!(points[0].is_acquired);
            if rows > 1 {
                assert_eq!(points[1].timestamp_us - points[0].timestamp_us, 100_000);
            }
        }
    }
}

#[test]
fn gps5_time_fix_and_default_scales() {
    for scale in [false, true] {
        for (fix, utc, acquired) in [
            (Some(3), true, true),
            (None, true, false),
            (None, false, false),
            (Some(0), true, false),
            (Some(2), false, true),
        ] {
            let points = parse_both(&wire(false, false, 2, 0, fix, scale, utc));
            assert_eq!(points.len(), 2);
            assert_eq!(points[0].is_acquired, acquired);
            assert_eq!(points[0].dop, None);
            assert_eq!(
                points[0].timestamp_us,
                if utc { 1_699_963_200_000_000 } else { 0 }
            );
            assert_eq!(points[1].timestamp_us, points[0].timestamp_us);
            assert_eq!(points[0].speed, Some(5.0));
        }
    }
}

#[test]
fn gps9_frame_fix_compatibility_is_bounded() {
    for (row, frame, acquired) in [
        (0, None, false),
        (0, Some(3), true),
        (3, Some(0), true),
        (1, Some(1), false),
        (99, Some(99), false),
    ] {
        let points = parse_both(&wire(true, false, 1, row, frame, false, false));
        assert_eq!(points[0].is_acquired, acquired);
    }
}

#[test]
fn gps9_takes_precedence_over_the_same_receivers_gps5_stream() {
    let gps5 = wire(false, false, 2, 0, Some(3), true, true);
    let gps9 = wire(true, true, 3, 0, None, true, false);
    let mut streams = gps5[8..].to_vec();
    streams.extend_from_slice(&gps9[8..]);
    let data = klv(b"DEVC", 0, 1, streams.len() as u16, &streams);
    let full = parse_raw_gpmf(&data).unwrap();
    assert_eq!(full.gps_track.len(), 3);
    assert_eq!(full.gps_track[0].dop, Some(1.0));
    assert!(
        full.gps_track[0].is_acquired,
        "frame GPSF survives the upstream group split"
    );
}

#[test]
fn gps9_nondefault_scale_applies_to_coordinates_clock_fix_and_dop() {
    let mut body = ints(b"SCAL", 4, 9, &[100, 100, 10, 10, 10, 2, 10, 10, 2]);
    body.extend(ints(
        b"GPS9",
        36,
        1,
        &[1000, -2000, 30, 50, 60, 4, 100, 20, 6],
    ));
    let points = parse_both(&container(&body));
    let p = &points[0];
    assert_eq!(
        (p.lat, p.lon, p.alt, p.speed),
        (10.0, -20.0, 3.0, Some(5.0))
    );
    assert_eq!(p.timestamp_us, (946684800 + 2 * 86400 + 10) * 1_000_000);
    assert_eq!(p.dop, Some(2.0));
    assert!(p.is_acquired);
}

#[test]
fn gps9_optional_dop_never_drops_an_otherwise_valid_point() {
    for raw in [100.0f64, 0.0, -100.0, f64::NAN, f64::INFINITY] {
        for divisor in [
            Some(100.0f64),
            Some(0.0),
            Some(-1.0),
            Some(f64::NAN),
            Some(f64::INFINITY),
            Some(f64::MIN_POSITIVE),
            None,
        ] {
            for common in [false, true] {
                let mut body = Vec::new();
                if let Some(divisor) = divisor {
                    let scales = if common {
                        vec![divisor]
                    } else {
                        vec![1e7, 1e7, 1e3, 1e3, 1e3, 1.0, 1e3, divisor, 1.0]
                    };
                    body.extend(klv(
                        b"SCAL",
                        b'd',
                        8,
                        scales.len() as u16,
                        &scales
                            .iter()
                            .flat_map(|v| v.to_be_bytes())
                            .collect::<Vec<_>>(),
                    ));
                }
                body.extend(klv(b"TYPE", b'c', 1, 9, b"ddddddddd"));
                let row = [
                    377749000.0f64,
                    -1224194000.0,
                    10500.0,
                    5000.0,
                    5200.0,
                    8718.0,
                    44800000.0,
                    raw,
                    3.0,
                ];
                body.extend(klv(
                    b"GPS9",
                    b'?',
                    72,
                    1,
                    &row.iter().flat_map(|v| v.to_be_bytes()).collect::<Vec<_>>(),
                ));
                let points = parse_both(&container(&body));
                assert_eq!(points.len(), 1);
                let expected = divisor
                    .or(Some(100.0))
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .map(|v| raw / v)
                    .filter(|v| v.is_finite() && *v > 0.0);
                assert_eq!(points[0].dop, expected);
            }
        }
    }
}

#[test]
fn gps9_fractional_clock_zero_speed_and_invalid_scale_fallback() {
    let mut body = ints(b"SCAL", 4, 9, &[0, -1, 0, 0, 0, 0, 0, 0, 0]);
    body.extend(klv(b"TYPE", b'c', 1, 9, b"lllllLfSS"));
    let mut row = Vec::new();
    for v in [377749000i32, -1224194000, 10500, 0, 0, 8718] {
        row.extend(v.to_be_bytes());
    }
    row.extend(1250.5f32.to_be_bytes());
    row.extend(100u16.to_be_bytes());
    row.extend(0u16.to_be_bytes());
    body.extend(klv(b"GPS9", b'?', 32, 1, &row));
    let points = parse_both(&container(&body));
    assert_eq!(points[0].timestamp_us, 1_699_920_001_250_500);
    assert_eq!(points[0].speed, Some(0.0));
    assert_eq!(points[0].dop, None);
    assert!(!points[0].is_acquired);
}
