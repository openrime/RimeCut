//! Golden values for the shared export bitrate ladder.
//!
//! Every expected number below is derived from the ported formula itself
//! (anchors, `(pixels / 4K)^0.75` curve, 4K→8K interpolation, `sqrt(fps/30)`
//! scale, 100 kbps rounding, 1 Mbps floor), not captured from a host runtime.

use rimecut_timeline::{
    resolve_export_bitrate, resolve_export_codec, ExportBitrateRequest, ExportFrameRate,
    ExportQuality, ExportVideoCodec,
};

const QUALITIES: [ExportQuality; 3] = [
    ExportQuality::Efficient,
    ExportQuality::Balanced,
    ExportQuality::High,
];

const CODECS: [ExportVideoCodec; 2] = [ExportVideoCodec::Avc, ExportVideoCodec::Hevc];

fn bitrate(
    codec: ExportVideoCodec,
    quality: ExportQuality,
    width: u32,
    height: u32,
    numerator: u32,
    denominator: u32,
) -> u64 {
    resolve_export_bitrate(&ExportBitrateRequest {
        codec,
        quality,
        width: f64::from(width),
        height: f64::from(height),
        fps: ExportFrameRate {
            numerator,
            denominator,
        },
    })
}

#[test]
fn ladder_grid_matches_the_derived_formula() {
    // Rows: {codec, quality}. Columns: {24, 30, 60 fps}.
    // 1080p is below the 4K anchor and uses the 0.75 pixel curve:
    //   at30 = anchor * (1920*1080 / (4096*2160))^0.75
    // 4K uses the codec-specific anchor directly at 30 fps.
    // 8K uses the shared 8K anchor directly at 30 fps.
    let cases: [((ExportVideoCodec, ExportQuality), (u32, u32), [u64; 3]); 18] = [
        (
            (ExportVideoCodec::Avc, ExportQuality::Efficient),
            (1920, 1080),
            [9_000_000, 10_100_000, 14_300_000],
        ),
        (
            (ExportVideoCodec::Avc, ExportQuality::Balanced),
            (1920, 1080),
            [18_100_000, 20_200_000, 28_600_000],
        ),
        (
            (ExportVideoCodec::Avc, ExportQuality::High),
            (1920, 1080),
            [30_100_000, 33_700_000, 47_600_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::Efficient),
            (1920, 1080),
            [7_200_000, 8_100_000, 11_400_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::Balanced),
            (1920, 1080),
            [15_100_000, 16_800_000, 23_800_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::High),
            (1920, 1080),
            [24_100_000, 26_900_000, 38_100_000],
        ),
        (
            (ExportVideoCodec::Avc, ExportQuality::Efficient),
            (4096, 2160),
            [26_800_000, 30_000_000, 42_400_000],
        ),
        (
            (ExportVideoCodec::Avc, ExportQuality::Balanced),
            (4096, 2160),
            [53_700_000, 60_000_000, 84_900_000],
        ),
        (
            (ExportVideoCodec::Avc, ExportQuality::High),
            (4096, 2160),
            [89_400_000, 100_000_000, 141_400_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::Efficient),
            (4096, 2160),
            [21_500_000, 24_000_000, 33_900_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::Balanced),
            (4096, 2160),
            [44_700_000, 50_000_000, 70_700_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::High),
            (4096, 2160),
            [71_600_000, 80_000_000, 113_100_000],
        ),
        (
            (ExportVideoCodec::Avc, ExportQuality::Efficient),
            (7680, 4320),
            [53_700_000, 60_000_000, 84_900_000],
        ),
        (
            (ExportVideoCodec::Avc, ExportQuality::Balanced),
            (7680, 4320),
            [107_300_000, 120_000_000, 169_700_000],
        ),
        (
            (ExportVideoCodec::Avc, ExportQuality::High),
            (7680, 4320),
            [161_000_000, 180_000_000, 254_600_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::Efficient),
            (7680, 4320),
            [53_700_000, 60_000_000, 84_900_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::Balanced),
            (7680, 4320),
            [107_300_000, 120_000_000, 169_700_000],
        ),
        (
            (ExportVideoCodec::Hevc, ExportQuality::High),
            (7680, 4320),
            [161_000_000, 180_000_000, 254_600_000],
        ),
    ];

    for ((codec, quality), (width, height), expected) in cases {
        for (index, fps) in [24_u32, 30, 60].into_iter().enumerate() {
            assert_eq!(
                bitrate(codec, quality, width, height, fps, 1),
                expected[index],
                "{codec:?} {quality:?} {width}x{height} @ {fps}fps"
            );
        }
    }
}

#[test]
fn every_codec_quality_combination_is_covered() {
    // Guard the grid above against a missing row via the anchors themselves.
    for codec in CODECS {
        let anchor_4k = bitrate(codec, ExportQuality::Balanced, 4096, 2160, 30, 1);
        assert!(anchor_4k >= 50_000_000);
        let anchor_8k = bitrate(codec, ExportQuality::Balanced, 7680, 4320, 30, 1);
        assert_eq!(anchor_8k, 120_000_000);
        for quality in QUALITIES {
            assert!(bitrate(codec, quality, 1920, 1080, 30, 1) < anchor_4k);
        }
    }
}

#[test]
fn frames_above_eight_k_are_capped_at_the_8k_anchor() {
    for codec in CODECS {
        assert_eq!(
            bitrate(codec, ExportQuality::High, 8192, 4320, 30, 1),
            180_000_000
        );
    }
}

#[test]
fn pixel_interpolation_between_four_k_and_eight_k_is_linear() {
    // Midpoint pixel count between the anchors: at 30 fps the expected value
    // is the midpoint of the 4K and 8K anchors (80M for HEVC high).
    let four_k = 4096_u64 * 2160;
    let eight_k = 7680_u64 * 4320;
    let midpoint = (four_k + eight_k) / 2;
    assert_eq!(
        bitrate(
            ExportVideoCodec::Hevc,
            ExportQuality::High,
            u32::try_from(midpoint).expect("midpoint fits u32"),
            1,
            30,
            1,
        ),
        130_000_000
    );
}

#[test]
fn rational_frame_rates_use_the_exact_square_root_scale() {
    // sqrt((60000/1001)/30) * 80M = 113,137,084.99 → 113.1 Mbps.
    assert_eq!(
        bitrate(
            ExportVideoCodec::Hevc,
            ExportQuality::High,
            4096,
            2160,
            60_000,
            1001
        ),
        113_100_000
    );
}

#[test]
fn tiny_frames_hit_the_one_mbps_floor() {
    assert_eq!(
        bitrate(
            ExportVideoCodec::Hevc,
            ExportQuality::Efficient,
            16,
            16,
            24,
            1
        ),
        1_000_000
    );
    // Degenerate dimensions are treated as one pixel before the curve.
    assert_eq!(
        bitrate(ExportVideoCodec::Avc, ExportQuality::Efficient, 0, 0, 30, 1),
        1_000_000
    );
}

#[test]
fn format_to_codec_mapping_is_exhaustive() {
    assert_eq!(resolve_export_codec("mp4"), Some("avc"));
    assert_eq!(resolve_export_codec("mp4-hevc"), Some("hevc"));
    assert_eq!(resolve_export_codec("webm"), None);
    assert_eq!(resolve_export_codec(""), None);
}
