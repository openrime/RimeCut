//! Authoritative export schedule math shared by native and web hosts.
//!
//! All timeline positions use the 120 kHz [`time`] media-time scale.  The
//! schedule is intentionally compact: callers ask for an individual frame
//! timestamp instead of allocating one object per frame.

use serde::{Deserialize, Serialize};
use thiserror::Error;

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MICROS_PER_SECOND: i128 = 1_000_000;

fn default_include_tail_frame() -> bool {
    true
}

/// Rational frame rate supplied by an export request.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportFrameRate {
    pub numerator: u32,
    pub denominator: u32,
}

/// Input to [`build_export_plan`].
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportPlanRequest {
    pub payload_version: u32,
    pub duration_ticks: i64,
    pub fps: ExportFrameRate,
    #[serde(default)]
    pub sample_rate: Option<u32>,
    #[serde(default)]
    pub audio_window_size_ms: Option<u64>,
    #[serde(default = "default_include_tail_frame")]
    pub include_tail_frame: bool,
}

/// Whether a partial final timeline interval was represented in the plan.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportTailFrame {
    pub present: bool,
    /// Tick position returned for the tail frame.  Preview's policy clamps
    /// this to the last complete frame (`floor((duration - 1) / stride) *
    /// stride`), so a short or partial timeline can intentionally repeat its
    /// final complete frame rather than seek beyond the media duration.
    pub last_ticks: i64,
}

/// Compact, authoritative export schedule.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportPlan {
    pub ticks_per_frame: i64,
    pub frame_count: i64,
    pub tail_frame: ExportTailFrame,
    #[serde(skip)]
    duration_ticks: i64,
    #[serde(skip)]
    sample_rate: Option<u32>,
    #[serde(skip)]
    audio_window_size_ms: Option<u64>,
}

/// An audio output window.  `sample_count` follows the mixer rule
/// `max(1, ceil(window_duration_seconds * sample_rate))`.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportAudioWindow {
    pub start_micros: i64,
    pub end_micros: i64,
    pub sample_count: u64,
}

/// Quality tier of the export bitrate ladder.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ExportQuality {
    Efficient,
    Balanced,
    High,
}

/// Video codec whose 4K anchor differs in the export bitrate ladder.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ExportVideoCodec {
    Avc,
    Hevc,
}

/// Input to [`resolve_export_dimensions`].
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportDimensionsRequest {
    pub resolution_height: u32,
    pub render_width: u32,
    pub render_height: u32,
}

/// Even-aligned output dimensions resolved by [`resolve_export_dimensions`].
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportDimensions {
    pub width: u32,
    pub height: u32,
}

/// Input to [`resolve_export_bitrate`].
///
/// Width and height stay floating point to mirror the TypeScript caller's
/// `Math.max(1, width) * Math.max(1, height)` without an intermediate cast.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportBitrateRequest {
    pub codec: ExportVideoCodec,
    pub quality: ExportQuality,
    pub width: f64,
    pub height: f64,
    pub fps: ExportFrameRate,
}

#[derive(Debug, Clone, Error, PartialEq, Eq)]
pub enum ExportPlanError {
    #[error("payloadVersion must be 1")]
    UnsupportedPayloadVersion,
    #[error("durationTicks must be a non-negative safe integer")]
    InvalidDuration,
    #[error("fps numerator and denominator must be positive")]
    InvalidFps,
    #[error("fps is too high for the 120kHz timebase")]
    FpsTooHigh,
    #[error("sampleRate must be positive when provided")]
    InvalidSampleRate,
    #[error("audioWindowSizeMs must be positive when provided")]
    InvalidAudioWindow,
    #[error("frame index is outside the export plan")]
    FrameOutOfRange,
}

/// Build the deterministic export schedule.
///
/// `ticksPerFrame` exactly matches TypeScript's
/// `Math.round(120000 * denominator / numerator)` for positive values.
pub fn build_export_plan(request: &ExportPlanRequest) -> Result<ExportPlan, ExportPlanError> {
    if request.payload_version != 1 {
        return Err(ExportPlanError::UnsupportedPayloadVersion);
    }
    if request.duration_ticks < 0 || request.duration_ticks > MAX_SAFE_INTEGER {
        return Err(ExportPlanError::InvalidDuration);
    }
    if request.fps.numerator == 0 || request.fps.denominator == 0 {
        return Err(ExportPlanError::InvalidFps);
    }
    if request.sample_rate == Some(0) {
        return Err(ExportPlanError::InvalidSampleRate);
    }
    if request.audio_window_size_ms == Some(0) {
        return Err(ExportPlanError::InvalidAudioWindow);
    }

    let numerator = i128::from(request.fps.numerator);
    let denominator = i128::from(request.fps.denominator);
    // Positive integer division with +denominator/2 is Math.round for the
    // positive values used here, without an avoidable floating-point loss.
    let ticks_per_frame =
        ((i128::from(time::TICKS_PER_SECOND) * denominator) + numerator / 2) / numerator;
    let ticks_per_frame = i64::try_from(ticks_per_frame)
        .ok()
        .filter(|ticks| *ticks > 0)
        .ok_or(ExportPlanError::FpsTooHigh)?;

    let duration = request.duration_ticks;
    let complete_frames = duration / ticks_per_frame;
    let has_partial_tail = duration > 0 && duration % ticks_per_frame != 0;
    let tail_present = request.include_tail_frame && has_partial_tail;
    let frame_count = complete_frames + i64::from(tail_present);
    let last_ticks = if tail_present {
        // Match preview-render-policy's last-frame clamp.  `duration > 0`
        // is guaranteed by has_partial_tail here.
        ((duration - 1) / ticks_per_frame) * ticks_per_frame
    } else if complete_frames > 0 {
        (complete_frames - 1) * ticks_per_frame
    } else {
        0
    };

    Ok(ExportPlan {
        ticks_per_frame,
        frame_count,
        tail_frame: ExportTailFrame {
            present: tail_present,
            last_ticks,
        },
        duration_ticks: duration,
        sample_rate: request.sample_rate,
        audio_window_size_ms: request.audio_window_size_ms,
    })
}

/// Convert ticks to integer microseconds using exact integer arithmetic.
/// Rounding is nearest, with half values rounded away from zero (all accepted
/// export times are non-negative).
pub fn ticks_to_micros(ticks: i64) -> i64 {
    let numerator = i128::from(ticks) * MICROS_PER_SECOND;
    let denominator = i128::from(time::TICKS_PER_SECOND);
    let rounded = if numerator >= 0 {
        (numerator + denominator / 2) / denominator
    } else {
        (numerator - denominator / 2) / denominator
    };
    rounded as i64
}

/// Return `(ticks, ptsMicros)` for a planned frame index.
pub fn export_frame_time(plan: &ExportPlan, index: i64) -> Result<(i64, i64), ExportPlanError> {
    if index < 0 || index >= plan.frame_count {
        return Err(ExportPlanError::FrameOutOfRange);
    }
    let ticks = if plan.tail_frame.present && index == plan.frame_count - 1 {
        plan.tail_frame.last_ticks
    } else {
        index * plan.ticks_per_frame
    };
    Ok((ticks, ticks_to_micros(ticks)))
}

/// Build fixed-size audio windows using the windowed-audio-mixer semantics.
/// Full windows are `audioWindowSizeMs`; the final window is shortened to the
/// timeline duration.  A zero-duration plan still yields one one-sample
/// window, exactly like `Math.max(1, ceil(...))` in the TS mixer.  Window
/// boundaries are exact millisecond/microsecond values; only the final
/// duration boundary requires tick-to-microsecond nearest rounding.
pub fn export_audio_windows(plan: &ExportPlan) -> Vec<ExportAudioWindow> {
    let (sample_rate, window_ms) = match (plan.sample_rate, plan.audio_window_size_ms) {
        (Some(sample_rate), Some(window_ms)) if sample_rate > 0 && window_ms > 0 => {
            (u128::from(sample_rate), u128::from(window_ms))
        }
        _ => return Vec::new(),
    };

    let duration_ticks = u128::try_from(plan.duration_ticks).unwrap_or(0);
    let duration_micros = ticks_to_micros(plan.duration_ticks);
    // One millisecond is exactly 120 ticks in this timebase; this is the
    // integer equivalent of ceil(durationSeconds / windowSeconds).
    let ticks_per_window = window_ms * (time::TICKS_PER_SECOND as u128) / 1_000;
    let total_windows = std::cmp::max(
        1,
        (duration_ticks + ticks_per_window - 1) / ticks_per_window,
    );
    let mut windows = Vec::with_capacity(usize::try_from(total_windows).unwrap_or(usize::MAX));
    let window_micros = window_ms * 1_000;
    let rate_denominator = time::TICKS_PER_SECOND as u128;
    for index in 0..total_windows {
        let start_micros_u = index * window_micros;
        let start_ticks_numerator = index * ticks_per_window;
        let start_before_duration = start_ticks_numerator <= duration_ticks;
        if !start_before_duration {
            break;
        }
        let end_micros = std::cmp::min(
            duration_micros,
            i64::try_from(start_micros_u + window_micros).unwrap_or(i64::MAX),
        );
        let start_micros = i64::try_from(start_micros_u).unwrap_or(i64::MAX);
        let sample_count = if index + 1 < total_windows {
            // ceil(window_ms / 1000 * sample_rate)
            (window_ms * sample_rate + 999) / 1_000
        } else {
            // ceil((duration - window_start) * sample_rate), retaining the
            // exact rational rather than going through f64.
            let elapsed_numerator = duration_ticks - start_ticks_numerator;
            std::cmp::max(
                1,
                (elapsed_numerator * sample_rate + rate_denominator - 1) / rate_denominator,
            )
        };
        windows.push(ExportAudioWindow {
            start_micros,
            end_micros,
            sample_count: u64::try_from(sample_count).unwrap_or(u64::MAX),
        });
    }
    windows
}

/// Pixels of a DCI 4K frame (4096×2160), the ladder's first anchor.
const FOUR_K_PIXELS: f64 = 4096.0 * 2160.0;
/// Pixels of a UHD 8K frame (7680×4320), the ladder's upper anchor.
const EIGHT_K_PIXELS: f64 = 7680.0 * 4320.0;
/// Frame rate the ladder anchors are expressed at.
const BITRATE_REFERENCE_FPS: f64 = 30.0;
/// Every export carries at least this video bitrate.
const MIN_VIDEO_BITRATE: f64 = 1_000_000.0;
/// Intermediate bitrates are rounded to this step before the floor applies.
const BITRATE_ROUNDING_STEP: f64 = 100_000.0;

fn four_k_anchor_bitrate(codec: ExportVideoCodec, quality: ExportQuality) -> f64 {
    match (codec, quality) {
        (ExportVideoCodec::Avc, ExportQuality::Efficient) => 30_000_000.0,
        (ExportVideoCodec::Avc, ExportQuality::Balanced) => 60_000_000.0,
        (ExportVideoCodec::Avc, ExportQuality::High) => 100_000_000.0,
        (ExportVideoCodec::Hevc, ExportQuality::Efficient) => 24_000_000.0,
        (ExportVideoCodec::Hevc, ExportQuality::Balanced) => 50_000_000.0,
        (ExportVideoCodec::Hevc, ExportQuality::High) => 80_000_000.0,
    }
}

fn eight_k_anchor_bitrate(quality: ExportQuality) -> f64 {
    match quality {
        ExportQuality::Efficient => 60_000_000.0,
        ExportQuality::Balanced => 120_000_000.0,
        ExportQuality::High => 180_000_000.0,
    }
}

/// Resolve the video bitrate, in bits per second, for an export request.
///
/// This is the single implementation of the ladder shared by the web encoder
/// and the native export driver:
///
/// * below 4K the 4K anchor follows a `(pixels / 4K pixels) ^ 0.75` curve;
/// * between 4K and 8K the two anchors are interpolated linearly by pixel
///   position;
/// * at or above 8K the 8K anchor is used unchanged;
/// * the result is scaled by `sqrt(fps / 30)`, rounded to the nearest
///   100 kbps, then floored at 1 Mbps.
///
/// A zero frame-rate denominator is invalid upstream; it resolves to a zero
/// frame-rate scale and therefore the 1 Mbps floor instead of a non-finite
/// bitrate.
pub fn resolve_export_bitrate(request: &ExportBitrateRequest) -> u64 {
    let four_k_bitrate = four_k_anchor_bitrate(request.codec, request.quality);
    let eight_k_bitrate = eight_k_anchor_bitrate(request.quality);
    let pixels = request.width.max(1.0) * request.height.max(1.0);
    let bitrate_at_reference_fps = if pixels < FOUR_K_PIXELS {
        four_k_bitrate * (pixels / FOUR_K_PIXELS).powf(0.75)
    } else if pixels < EIGHT_K_PIXELS {
        let position = (pixels - FOUR_K_PIXELS) / (EIGHT_K_PIXELS - FOUR_K_PIXELS);
        four_k_bitrate + position * (eight_k_bitrate - four_k_bitrate)
    } else {
        eight_k_bitrate
    };

    let fps = if request.fps.denominator == 0 {
        0.0
    } else {
        f64::from(request.fps.numerator) / f64::from(request.fps.denominator)
    };
    let frame_rate_scale = (fps / BITRATE_REFERENCE_FPS).sqrt();
    let rounded = (bitrate_at_reference_fps * frame_rate_scale / BITRATE_ROUNDING_STEP).round()
        * BITRATE_ROUNDING_STEP;
    // All operands are finite and non-negative, so the cast saturates only
    // for absurd aspect/frame-rate inputs; the floor is the lower bound.
    rounded.max(MIN_VIDEO_BITRATE) as u64
}

/// Resolve even-aligned export dimensions for a preset `resolutionHeight` and
/// canvas aspect ratio (`renderWidth / renderHeight`).
///
/// For canvases wider than 16:9 (such as 2:1 panoramic or 21:9 ultrawide),
/// anchor the standard 16:9 preset width (`round_even(resolutionHeight * 16 / 9)`,
/// i.e. 1280/1920/2560/3840/7680) and divide by the canvas aspect ratio so 4K
/// 2:1 resolves to `3840x1920` and 8K 2:1 resolves to `7680x3840` within
/// hardware encoder width ceilings. Standard 16:9 and narrower/portrait
/// canvases keep the height-fixed formula.
pub fn resolve_export_dimensions(request: &ExportDimensionsRequest) -> ExportDimensions {
    let preset_height = request.resolution_height.max(2);
    let render_width = request.render_width.max(1);
    let render_height = request.render_height.max(1);
    if u64::from(render_width) * 9 > u64::from(render_height) * 16 {
        let standard_width = (f64::from(preset_height) * 16.0 / 9.0 / 2.0).round() * 2.0;
        let width = (standard_width as u32).max(2) & !1;
        let scaled_height =
            (f64::from(width) * f64::from(render_height) / f64::from(render_width) / 2.0).round()
                * 2.0;
        let height = (scaled_height as u32).max(2) & !1;
        ExportDimensions { width, height }
    } else {
        let height = preset_height & !1;
        let scaled_width =
            (f64::from(preset_height) * f64::from(render_width) / f64::from(render_height) / 2.0)
                .round()
                * 2.0;
        let width = (scaled_width as u32).max(2) & !1;
        ExportDimensions { width, height }
    }
}

/// Map an export container format to the video codec it carries.
///
/// `"mp4"` carries AVC and `"mp4-hevc"` carries HEVC; other containers are
/// rejected by callers rather than silently assigned a codec.
pub fn resolve_export_codec(format: &str) -> Option<&'static str> {
    match format {
        "mp4" => Some("avc"),
        "mp4-hevc" => Some("hevc"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(duration_ticks: i64, fps: ExportFrameRate) -> ExportPlanRequest {
        ExportPlanRequest {
            payload_version: 1,
            duration_ticks,
            fps,
            sample_rate: None,
            audio_window_size_ms: None,
            include_tail_frame: true,
        }
    }

    #[test]
    fn integer_30fps_schedule() {
        let plan = build_export_plan(&request(
            480_000,
            ExportFrameRate {
                numerator: 30,
                denominator: 1,
            },
        ))
        .unwrap();
        assert_eq!(plan.ticks_per_frame, 4_000);
        assert_eq!(plan.frame_count, 120);
        assert_eq!(export_frame_time(&plan, 1), Ok((4_000, 33_333)));
    }

    #[test]
    fn rational_24000_1001_schedule() {
        let plan = build_export_plan(&request(
            120_000,
            ExportFrameRate {
                numerator: 24_000,
                denominator: 1_001,
            },
        ))
        .unwrap();
        assert_eq!(plan.ticks_per_frame, 5_005);
    }

    #[test]
    fn tail_is_only_partial_and_is_clamped() {
        // 8000 ticks @ 30fps = exactly 2 frames (4000 each) — no tail.
        let exact = build_export_plan(&request(
            8_000,
            ExportFrameRate {
                numerator: 30,
                denominator: 1,
            },
        ))
        .unwrap();
        assert!(!exact.tail_frame.present);
        assert_eq!(exact.frame_count, 2);
        assert_eq!(exact.tail_frame.last_ticks, 8_000 - 4_000);
        // 8001 ticks = 2 complete frames + 1-tick partial → tail frame at
        // the third frame boundary 8000 per the preview clamp formula
        // ((duration-1)/tpf)*tpf; count = 3.
        let partial = build_export_plan(&request(
            8_001,
            ExportFrameRate {
                numerator: 30,
                denominator: 1,
            },
        ))
        .unwrap();
        assert!(partial.tail_frame.present);
        assert_eq!(partial.tail_frame.last_ticks, 8_000);
        assert_eq!(partial.frame_count, 3);
    }

    #[test]
    fn audio_oracle_48k_1024ish_window() {
        let mut req = request(
            1_250_000,
            ExportFrameRate {
                numerator: 30,
                denominator: 1,
            },
        );
        req.sample_rate = Some(48_000);
        req.audio_window_size_ms = Some(21);
        let plan = build_export_plan(&req).unwrap();
        let windows = export_audio_windows(&plan);
        assert_eq!(windows.len(), 497);
        assert_eq!(windows[0].sample_count, 1_008);
        assert_eq!(windows.last().unwrap().sample_count, 32);
    }

    #[test]
    fn zero_duration_retains_the_mixer_silent_window() {
        let mut req = request(
            0,
            ExportFrameRate {
                numerator: 30,
                denominator: 1,
            },
        );
        req.sample_rate = Some(48_000);
        req.audio_window_size_ms = Some(21);
        let plan = build_export_plan(&req).unwrap();
        assert_eq!(plan.frame_count, 0);
        assert_eq!(
            export_audio_windows(&plan),
            vec![ExportAudioWindow {
                start_micros: 0,
                end_micros: 0,
                sample_count: 1,
            }]
        );
    }

    #[test]
    fn microsecond_conversion_rounds_exactly() {
        assert_eq!(ticks_to_micros(1_001), 8_342);
    }

    #[test]
    fn malformed_requests_are_rejected() {
        let mut req = request(
            0,
            ExportFrameRate {
                numerator: 0,
                denominator: 1,
            },
        );
        assert_eq!(build_export_plan(&req), Err(ExportPlanError::InvalidFps));
        req.fps = ExportFrameRate {
            numerator: 30,
            denominator: 1,
        };
        req.sample_rate = Some(0);
        assert_eq!(
            build_export_plan(&req),
            Err(ExportPlanError::InvalidSampleRate)
        );
        assert!(serde_json::from_str::<ExportPlanRequest>(
            r#"{"payloadVersion":1,"durationTicks":0,"fps":{"numerator":30,"denominator":1},"unexpected":true}"#, 
        )
        .is_err());
    }

    #[test]
    fn panoramic_wide_export_dimensions_anchor_standard_width() {
        let cases = [
            // 2:1 panoramic canvas: anchor standard 16:9 width and divide by aspect.
            (720, 3840, 1920, 1280, 640),
            (1080, 3840, 1920, 1920, 960),
            (1440, 3840, 1920, 2560, 1280),
            (2160, 7680, 3840, 3840, 1920),
            (4320, 7680, 3840, 7680, 3840),
            // 21:9 ultrawide canvas.
            (2160, 2560, 1080, 3840, 1620),
            (4320, 2560, 1080, 7680, 3240),
            // 16:9 and narrower/portrait canvases retain height-fixed dimensions.
            (1080, 1920, 1080, 1920, 1080),
            (2160, 1920, 1080, 3840, 2160),
            (4320, 1920, 1080, 7680, 4320),
            (1080, 1440, 1080, 1440, 1080),
            (1080, 1080, 1080, 1080, 1080),
            (1080, 1080, 1920, 608, 1080),
        ];
        for (resolution_height, render_width, render_height, expected_w, expected_h) in cases {
            assert_eq!(
                resolve_export_dimensions(&ExportDimensionsRequest {
                    resolution_height,
                    render_width,
                    render_height,
                }),
                ExportDimensions {
                    width: expected_w,
                    height: expected_h,
                },
                "preset={resolution_height} canvas={render_width}x{render_height}"
            );
        }
    }
}
