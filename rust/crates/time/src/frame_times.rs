//! Portable source PTS in microseconds, deliberately independent of MediaTime ticks.
use base64::{
    Engine, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};

const SAFE: i64 = 9_007_199_254_740_991;
const DELTA: &str = "delta-varint-us-v1";
const FLOAT: &str = "f64-le-us-v1";

#[derive(Debug, serde::Serialize)]
pub struct EncodedVideoFrameTimes {
    pub encoding: &'static str,
    pub count: usize,
    pub data: String,
}

/// Match exposure records to presentation frames by ordinal after verifying
/// the first frame and cadence. The two clocks can drift past half a frame.
pub fn match_frame_exposure_centers(
    pts: &[f64],
    exposure_times: &[f64],
    shutter_us: &[f64],
) -> Option<Vec<f64>> {
    if pts.len() < 2
        || exposure_times.len() != shutter_us.len()
        || !pts.iter().chain(exposure_times).all(|t| t.is_finite())
        || !pts.windows(2).all(|pair| pair[0] < pair[1])
        || !exposure_times.windows(2).all(|pair| pair[0] < pair[1])
    {
        return None;
    }
    let first_tolerance = (pts[1] - pts[0]) * 0.25;
    let first = exposure_times.partition_point(|t| *t < pts[0] - first_tolerance);
    let end = first.checked_add(pts.len())?;
    let capture = exposure_times.get(first..end)?;
    if (capture[0] - pts[0]).abs() > first_tolerance || capture[1] <= pts[0] + first_tolerance {
        return None;
    }

    let mut centers = Vec::new();
    reserve(&mut centers, pts.len()).ok()?;
    for (i, (&time, &shutter)) in capture.iter().zip(&shutter_us[first..end]).enumerate() {
        if !shutter.is_finite() || shutter <= 0.0 {
            return None;
        }
        if i > 0 {
            let period = pts[i] - pts[i - 1];
            let capture_period = time - capture[i - 1];
            if (period - capture_period).abs() > (period / 8.0).min(1_000.0) {
                return None;
            }
            let elapsed = pts[i] - pts[0];
            if (time - capture[0] - elapsed).abs() > 1_000.0 + elapsed * 0.002 {
                return None;
            }
        }
        let center = time - shutter * 0.5;
        if !center.is_finite() || centers.last().is_some_and(|previous| *previous >= center) {
            return None;
        }
        centers.push(center);
    }
    Some(centers)
}

fn reserve<T>(buffer: &mut Vec<T>, count: usize) -> Result<(), String> {
    buffer
        .try_reserve_exact(count)
        .map_err(|_| "Video frame timing allocation failed".into())
}

pub fn encode_video_frame_times(times: &[f64]) -> Result<EncodedVideoFrameTimes, String> {
    let integer = times.iter().all(|t| {
        t.is_finite()
            && t.fract() == 0.0
            && t.abs() <= SAFE as f64
            && t.to_bits() != (-0.0_f64).to_bits()
    });
    let mut bytes = Vec::new();
    reserve(
        &mut bytes,
        times
            .len()
            .checked_mul(8)
            .ok_or("Video frame timing size overflow")?,
    )?;
    let encoding = if integer {
        let mut previous = 0_i64;
        for &time in times {
            let current = time as i64;
            // Both endpoints are safe integers; their difference and zigzag fit i64/u64.
            let delta = current - previous;
            let mut value = if delta < 0 {
                (-delta as u64) * 2 - 1
            } else {
                delta as u64 * 2
            };
            loop {
                let byte = (value & 127) as u8;
                value >>= 7;
                bytes.push(byte | if value > 0 { 128 } else { 0 });
                if value == 0 {
                    break;
                }
            }
            previous = current;
        }
        DELTA
    } else {
        for time in times {
            bytes.extend_from_slice(&time.to_le_bytes());
        }
        FLOAT
    };
    let mut data = String::new();
    let capacity =
        base64::encoded_len(bytes.len(), true).ok_or("Video frame timing size overflow")?;
    data.try_reserve_exact(capacity)
        .map_err(|_| "Video frame timing allocation failed")?;
    base64::engine::general_purpose::STANDARD.encode_string(&bytes, &mut data);
    Ok(EncodedVideoFrameTimes {
        encoding,
        count: times.len(),
        data,
    })
}

pub fn decode_video_frame_times(
    encoding: &str,
    count: usize,
    data: &str,
) -> Result<Vec<f64>, String> {
    if encoding != DELTA && encoding != FLOAT {
        return Err("Invalid video frame timing encoding".into());
    }
    // HTML atob ignores exactly ASCII whitespace, accepts missing padding and unused bits.
    let mut compact = Vec::new();
    reserve(&mut compact, data.len())?;
    compact.extend(
        data.bytes()
            .filter(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 12)),
    );
    let config = GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true);
    let engine = GeneralPurpose::new(&alphabet::STANDARD, config);
    let mut bytes = Vec::new();
    reserve(&mut bytes, base64::decoded_len_estimate(compact.len()))?;
    engine
        .decode_vec(&compact, &mut bytes)
        .map_err(|_| "Invalid video frame timing base64")?;
    if encoding == FLOAT {
        if count.checked_mul(8) != Some(bytes.len()) {
            return Err("Invalid f64 video frame timing length".into());
        }
    } else if count > bytes.len() {
        return Err("Invalid video frame timing count".into());
    }
    let mut result = Vec::new();
    reserve(&mut result, count)?;
    if encoding == FLOAT {
        for chunk in bytes.chunks_exact(8) {
            let mut value = [0; 8];
            value.copy_from_slice(chunk);
            result.push(f64::from_le_bytes(value));
        }
    } else {
        let mut offset = 0;
        let mut previous = 0_i64;
        for _ in 0..count {
            let mut value = 0_u64;
            for shift in (0..=49).step_by(7) {
                let byte = *bytes
                    .get(offset)
                    .ok_or("Truncated video frame timing delta")?;
                offset += 1;
                value |= u64::from(byte & 127) << shift;
                if byte & 128 == 0 {
                    break;
                }
                if shift == 49 {
                    return Err("Overlong video frame timing delta".into());
                }
            }
            let delta = if value & 1 == 1 {
                -((value / 2 + 1) as i64)
            } else {
                (value / 2) as i64
            };
            previous = previous
                .checked_add(delta)
                .ok_or("Video frame timing overflow")?;
            if !(-SAFE..=SAFE).contains(&previous) {
                return Err("Unsafe video frame timestamp".into());
            }
            result.push(previous as f64);
        }
        if offset != bytes.len() {
            return Err("Trailing video frame timing data".into());
        }
    }
    Ok(result)
}
