use time::{decode_video_frame_times, encode_video_frame_times, match_frame_exposure_centers};

#[test]
fn exposure_frames_keep_their_ordinal_when_capture_drifts_past_half_a_frame() {
    let pts: Vec<_> = (0..7_091).map(|i| f64::from(i) * 33_367.0).collect();
    let exposure: Vec<_> = (-2..7_093).map(|i| f64::from(i) * 33_364.0).collect();
    let shutters = vec![20_000.0; exposure.len()];
    let centers = match_frame_exposure_centers(&pts, &exposure, &shutters).unwrap();
    assert_eq!(centers[0], -10_000.0);
    assert!(pts[7_090] - exposure[7_092] > 33_367.0 / 2.0);
    assert_eq!(centers[7_090], exposure[7_092] - 10_000.0);
}

#[test]
fn exposure_matching_rejects_misaligned_or_missing_frames() {
    let pts = [0.0, 33_367.0, 66_734.0, 100_101.0];
    for exposure in [
        [12_000.0, 45_367.0, 78_734.0, 112_101.0],
        [0.0, 33_367.0, 100_101.0, 133_468.0],
        [0.0, 33_367.0, 33_367.0, 66_734.0],
    ] {
        assert!(match_frame_exposure_centers(&pts, &exposure, &[1_000.0; 4]).is_none());
    }
    assert!(match_frame_exposure_centers(&pts, &pts[..3], &[1_000.0; 3]).is_none());
}

#[test]
fn matches_legacy_typescript_bytes() {
    for (times, data) in [
        (vec![], ""),
        (vec![-10.0, 0.0, 0.0, 33333.0, 12.0], "ExQA6ogE0YgE"),
        (
            vec![-9007199254740991.0, 9007199254740991.0, -9007199254740991.0],
            "/f///////x/8////////P/v///////8/",
        ),
    ] {
        let encoded = encode_video_frame_times(&times).unwrap();
        assert_eq!(encoded.encoding, "delta-varint-us-v1");
        assert_eq!(encoded.count, times.len());
        assert_eq!(encoded.data, data);
        assert_eq!(
            decode_video_frame_times(&encoded.encoding, encoded.count, data).unwrap(),
            times
        );
    }
}

#[test]
fn preserves_special_floats_without_json_numbers() {
    let times = [-0.0, 1.5, f64::NAN, f64::INFINITY, f64::NEG_INFINITY];
    let encoded = encode_video_frame_times(&times).unwrap();
    assert_eq!(encoded.encoding, "f64-le-us-v1");
    assert_eq!(
        encoded.data,
        "AAAAAAAAAIAAAAAAAAD4PwAAAAAAAPh/AAAAAAAA8H8AAAAAAADw/w=="
    );
    let decoded =
        decode_video_frame_times(&encoded.encoding, encoded.count, &encoded.data).unwrap();
    for (actual, expected) in decoded.iter().zip(times) {
        assert!(actual.is_nan() && expected.is_nan() || actual.to_bits() == expected.to_bits());
    }
}

#[test]
fn accepts_atob_whitespace_unpadded_and_unused_bits() {
    for data in ["Ag==", "Ag", " A\t g\r=\n=\x0c", "Ah=="] {
        assert_eq!(
            decode_video_frame_times("delta-varint-us-v1", 1, data).unwrap(),
            vec![1.0]
        );
    }
    // Existing v1 accepts nonminimal varints, up to eight bytes.
    assert_eq!(
        decode_video_frame_times("delta-varint-us-v1", 1, "gAA=").unwrap(),
        vec![0.0]
    );
}

#[test]
fn rejects_corruption_before_count_based_allocation() {
    for (encoding, count, data) in [
        ("v2", 0, ""),
        ("f64-le-us-v1", usize::MAX, ""),
        ("f64-le-us-v1", 1, "AA=="),
        ("delta-varint-us-v1", usize::MAX, "AA=="),
        ("delta-varint-us-v1", 1, "gA=="),
        ("delta-varint-us-v1", 1, "gICAgICAgICA"),
        ("delta-varint-us-v1", 1, "//////////8="),
        ("delta-varint-us-v1", 0, "AA=="),
        ("delta-varint-us-v1", 1, "A"),
        ("delta-varint-us-v1", 1, "Ag==="),
        ("delta-varint-us-v1", 1, "_g=="),
    ] {
        assert!(
            decode_video_frame_times(encoding, count, data).is_err(),
            "{encoding} {count} {data}"
        );
    }
}
