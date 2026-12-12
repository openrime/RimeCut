//! Versioned, little-endian transport for telemetry across native/JS boundaries.

use crate::*;
use serde::Serialize;

const HEADER_LEN: usize = 40;
const STRIDES: [usize; 5] = [56, 40, 40, 40, 32];

// Borrow metadata so encoding never clones the high-rate tracks (or GPS).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Metadata<'a> {
    camera_brand: &'a Option<String>,
    camera_model: &'a Option<String>,
    frame_exposure: &'a [FrameExposure],
    #[serde(skip_serializing_if = "Option::is_none")]
    device_frame_times: Option<&'a [[i64; 2]]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_frame_timing_status: Option<crate::DeviceFrameTimingStatus>,
    #[serde(rename = "gps")]
    gps_track: &'a [GpsPoint],
    gps_sampling_rate_hz: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gps_time_base: Option<GpsTimeBase>,
    #[serde(rename = "lens")]
    lens_profile: &'a Option<LensProfile>,
    frame_readout_time: Option<f64>,
    imu_orientation: &'a Option<String>,
    #[serde(rename = "exposure")]
    exposure_track: &'a [ExposureSample],
    in_camera_stabilizer: &'a Option<String>,
    dual_lens_calibration: &'a Option<DualLensCalibration>,
}

/// Encode metadata as JSON and high-rate tracks as exact f64/i64 records.
pub fn encode_transport(telemetry: &MediaTelemetry) -> Result<Vec<u8>, String> {
    let counts = [
        telemetry.imu_samples.len(),
        telemetry.quaternions.len(),
        telemetry.stabilization_targets.len(),
        telemetry.current_orientations.len(),
        telemetry.magnetometer.len(),
    ];
    for count in counts {
        u32::try_from(count).map_err(|_| "telemetry track exceeds u32 sample count")?;
    }
    let mut bytes = vec![0; HEADER_LEN];
    serde_json::to_writer(
        &mut bytes,
        &Metadata {
            camera_brand: &telemetry.camera_brand,
            camera_model: &telemetry.camera_model,
            frame_exposure: &telemetry.frame_exposure,
            device_frame_times: telemetry.device_frame_times.as_deref(),
            device_frame_timing_status: telemetry.device_frame_timing_status,
            gps_track: &telemetry.gps_track,
            gps_sampling_rate_hz: telemetry.gps_sampling_rate_hz,
            gps_time_base: telemetry.gps_time_base,
            lens_profile: &telemetry.lens_profile,
            frame_readout_time: telemetry.frame_readout_time,
            imu_orientation: &telemetry.imu_orientation,
            exposure_track: &telemetry.exposure_track,
            in_camera_stabilizer: &telemetry.in_camera_stabilizer,
            dual_lens_calibration: &telemetry.dual_lens_calibration,
        },
    )
    .map_err(|error| format!("invalid telemetry metadata: {error}"))?;
    let metadata_len = u32::try_from(bytes.len() - HEADER_LEN)
        .map_err(|_| "telemetry metadata exceeds u32 byte length")?;
    let total = transport_len(metadata_len as usize, &counts)?;
    bytes
        .try_reserve_exact(total - bytes.len())
        .map_err(|error| format!("telemetry transport allocation failed: {error}"))?;
    bytes[..4].copy_from_slice(b"RMT1");
    bytes[4..8].copy_from_slice(&1u32.to_le_bytes());
    bytes[8..16].copy_from_slice(&(total as u64).to_le_bytes());
    bytes[16..20].copy_from_slice(&metadata_len.to_le_bytes());
    for (index, count) in counts.iter().enumerate() {
        bytes[20 + index * 4..24 + index * 4].copy_from_slice(&(*count as u32).to_le_bytes());
    }
    for sample in &telemetry.imu_samples {
        bytes.extend_from_slice(&sample.timestamp_us.to_le_bytes());
        for value in sample.gyro.iter().chain(&sample.accel) {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
    }
    for track in [
        &telemetry.quaternions,
        &telemetry.stabilization_targets,
        &telemetry.current_orientations,
    ] {
        for sample in track {
            bytes.extend_from_slice(&sample.timestamp_us.to_le_bytes());
            for value in [sample.w, sample.x, sample.y, sample.z] {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
    }
    for sample in &telemetry.magnetometer {
        bytes.extend_from_slice(&sample.timestamp_us.to_le_bytes());
        for value in sample.mag {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
    }
    Ok(bytes)
}

/// Reject incomplete, unsupported or inconsistent transports before allocating tracks.
pub fn decode_transport(bytes: &[u8]) -> Result<MediaTelemetry, String> {
    if bytes.len() < HEADER_LEN || &bytes[..4] != b"RMT1" {
        return Err("invalid telemetry transport header".into());
    }
    if u32_at(bytes, 4) != 1 {
        return Err("unsupported telemetry transport version".into());
    }
    let total = u64_at(bytes, 8);
    if usize::try_from(total).ok() != Some(bytes.len()) {
        return Err("telemetry transport total length mismatch".into());
    }
    let metadata_len = u32_at(bytes, 16) as usize;
    let counts = std::array::from_fn(|index| u32_at(bytes, 20 + index * 4) as usize);
    if transport_len(metadata_len, &counts)? != bytes.len() {
        return Err("telemetry transport track length mismatch".into());
    }
    let mut cursor = HEADER_LEN + metadata_len;
    if bytes[HEADER_LEN..cursor]
        .iter()
        .find(|byte| !byte.is_ascii_whitespace())
        != Some(&b'{')
    {
        return Err("telemetry metadata must be an object".into());
    }
    let mut telemetry: MediaTelemetry = serde_json::from_slice(&bytes[HEADER_LEN..cursor])
        .map_err(|error| format!("invalid telemetry metadata: {error}"))?;
    if !telemetry.imu_samples.is_empty()
        || !telemetry.quaternions.is_empty()
        || !telemetry.stabilization_targets.is_empty()
        || !telemetry.current_orientations.is_empty()
        || !telemetry.magnetometer.is_empty()
    {
        return Err("telemetry metadata contains duplicate binary tracks".into());
    }
    telemetry.imu_samples = reserve_samples(counts[0])?;
    for record in bytes[cursor..cursor + counts[0] * STRIDES[0]].chunks_exact(STRIDES[0]) {
        telemetry.imu_samples.push(ImuSample {
            timestamp_us: i64_at(record, 0),
            gyro: std::array::from_fn(|index| f64_at(record, 8 + index * 8)),
            accel: std::array::from_fn(|index| f64_at(record, 32 + index * 8)),
        });
    }
    cursor += counts[0] * STRIDES[0];
    for (index, track) in [
        &mut telemetry.quaternions,
        &mut telemetry.stabilization_targets,
        &mut telemetry.current_orientations,
    ]
    .into_iter()
    .enumerate()
    {
        *track = reserve_samples(counts[index + 1])?;
        let len = counts[index + 1] * STRIDES[index + 1];
        for record in bytes[cursor..cursor + len].chunks_exact(STRIDES[index + 1]) {
            track.push(QuaternionSample {
                timestamp_us: i64_at(record, 0),
                w: f64_at(record, 8),
                x: f64_at(record, 16),
                y: f64_at(record, 24),
                z: f64_at(record, 32),
            });
        }
        cursor += len;
    }
    telemetry.magnetometer = reserve_samples(counts[4])?;
    for record in bytes[cursor..].chunks_exact(STRIDES[4]) {
        telemetry.magnetometer.push(MagnetometerSample {
            timestamp_us: i64_at(record, 0),
            mag: std::array::from_fn(|index| f64_at(record, 8 + index * 8)),
        });
    }
    Ok(telemetry)
}

fn transport_len(metadata_len: usize, counts: &[usize; 5]) -> Result<usize, String> {
    counts
        .iter()
        .zip(STRIDES)
        .try_fold(
            HEADER_LEN
                .checked_add(metadata_len)
                .ok_or_else(|| "telemetry transport length overflow".to_string())?,
            |total, (count, stride)| total.checked_add(count.checked_mul(stride)?),
        )
        .ok_or_else(|| "telemetry transport length overflow".to_string())
}

fn reserve_samples<T>(count: usize) -> Result<Vec<T>, String> {
    let mut samples = Vec::new();
    samples
        .try_reserve_exact(count)
        .map_err(|error| format!("telemetry sample allocation failed: {error}"))?;
    Ok(samples)
}

fn u64_at(bytes: &[u8], offset: usize) -> u64 {
    let mut value = [0; 8];
    value.copy_from_slice(&bytes[offset..offset + 8]);
    u64::from_le_bytes(value)
}

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    let mut value = [0; 4];
    value.copy_from_slice(&bytes[offset..offset + 4]);
    u32::from_le_bytes(value)
}

fn i64_at(bytes: &[u8], offset: usize) -> i64 {
    let mut value = [0; 8];
    value.copy_from_slice(&bytes[offset..offset + 8]);
    i64::from_le_bytes(value)
}

fn f64_at(bytes: &[u8], offset: usize) -> f64 {
    let mut value = [0; 8];
    value.copy_from_slice(&bytes[offset..offset + 8]);
    f64::from_le_bytes(value)
}

#[cfg(test)]
mod tests {
    #[test]
    fn carries_device_frame_timing_status_without_changing_legacy_metadata() {
        use crate::{DeviceFrameTimingStatus::*, MediaTelemetry};
        for status in [
            None,
            Some(VerifiedIdentity),
            Some(Mapped),
            Some(Unavailable),
        ] {
            let telem = MediaTelemetry {
                device_frame_timing_status: status,
                ..Default::default()
            };
            let decoded =
                super::decode_transport(&super::encode_transport(&telem).unwrap()).unwrap();
            assert_eq!(decoded.device_frame_timing_status, status);
        }
    }

    use super::*;

    fn fixture() -> (Vec<u8>, serde_json::Value) {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/transport-v1.json")).unwrap();
        let hex = fixture["hex"].as_str().unwrap();
        let bytes = (0..hex.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap())
            .collect();
        (bytes, fixture["expected"].clone())
    }

    #[test]
    fn shared_ts_fixture_preserves_metadata_and_exact_tracks() {
        let (bytes, expected) = fixture();
        let expected: MediaTelemetry = serde_json::from_value(expected).unwrap();
        let expected = serde_json::to_value(expected).unwrap();
        let telemetry = decode_transport(&bytes).unwrap();
        let actual = serde_json::to_value(&telemetry).unwrap();
        for field in [
            "cameraBrand",
            "cameraModel",
            "frameExposure",
            "gps",
            "gpsSamplingRateHz",
            "gpsTimeBase",
            "lens",
            "frameReadoutTime",
            "imuOrientation",
            "exposure",
            "inCameraStabilizer",
            "dualLensCalibration",
        ] {
            assert_eq!(actual[field], expected[field], "metadata field {field}");
        }
        assert_eq!(
            telemetry.imu_samples[0].timestamp_us,
            -9_007_199_254_740_991
        );
        assert_eq!(telemetry.quaternions[0].timestamp_us, 9_007_199_254_740_991);
        assert_eq!(telemetry.imu_samples[0].gyro[0].to_bits(), 0.1f64.to_bits());
        assert_eq!(
            telemetry.imu_samples[0].gyro[1].to_bits(),
            (-0.0f64).to_bits()
        );
        assert_eq!(telemetry.imu_samples[0].gyro[2].to_bits(), 1);
        assert_eq!(
            telemetry.imu_samples[0].accel[0].to_bits(),
            1.2345678901234567f64.to_bits()
        );
        assert_eq!(telemetry.stabilization_targets[0].timestamp_us, -123_456);
        assert_eq!(telemetry.current_orientations[0].timestamp_us, 654_321);
        assert_eq!(telemetry.magnetometer[0].mag, [25.125, -50.25, 100.5]);
        let encoded = encode_transport(&telemetry).unwrap();
        let original_payload = HEADER_LEN + u32_at(&bytes, 16) as usize;
        let encoded_payload = HEADER_LEN + u32_at(&encoded, 16) as usize;
        assert_eq!(&encoded[encoded_payload..], &bytes[original_payload..]);
        assert_eq!(
            serde_json::to_value(decode_transport(&encoded).unwrap()).unwrap(),
            actual
        );
    }

    #[test]
    fn empty_tracks_and_full_i64_and_f64_domains_round_trip() {
        let empty = encode_transport(&MediaTelemetry::default()).unwrap();
        assert!(decode_transport(&empty).unwrap().imu_samples.is_empty());
        let telemetry = MediaTelemetry {
            imu_samples: vec![ImuSample {
                timestamp_us: i64::MIN,
                gyro: [
                    f64::from_bits(0x7ff8_1234_5678_9abc),
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                ],
                accel: [-0.0, f64::MAX, f64::MIN_POSITIVE],
            }],
            quaternions: vec![QuaternionSample {
                timestamp_us: i64::MAX,
                w: 1.0,
                x: 0.0,
                y: 0.0,
                z: 0.0,
            }],
            ..Default::default()
        };
        let decoded = decode_transport(&encode_transport(&telemetry).unwrap()).unwrap();
        assert_eq!(decoded.imu_samples[0].timestamp_us, i64::MIN);
        assert_eq!(decoded.quaternions[0].timestamp_us, i64::MAX);
        for (actual, expected) in decoded.imu_samples[0]
            .gyro
            .iter()
            .zip(telemetry.imu_samples[0].gyro)
        {
            assert_eq!(actual.to_bits(), expected.to_bits());
        }
        for (actual, expected) in decoded.imu_samples[0]
            .accel
            .iter()
            .zip(telemetry.imu_samples[0].accel)
        {
            assert_eq!(actual.to_bits(), expected.to_bits());
        }
    }

    #[test]
    fn rejects_header_lengths_counts_metadata_and_trailing_bytes() {
        let (bytes, _) = fixture();
        for length in [0, 3, HEADER_LEN - 1, bytes.len() - 1] {
            assert!(decode_transport(&bytes[..length]).is_err());
        }
        for (offset, replacement) in [(0, 0), (4, 2), (8, 0), (16, 255), (20, 255)] {
            let mut malformed = bytes.clone();
            malformed[offset] = replacement;
            assert!(decode_transport(&malformed).is_err(), "offset {offset}");
        }
        let mut trailing = bytes.clone();
        trailing.push(0);
        assert!(decode_transport(&trailing).is_err());
        let len = trailing.len() as u64;
        trailing[8..16].copy_from_slice(&len.to_le_bytes());
        assert!(decode_transport(&trailing).is_err());
        let mut invalid_json = bytes;
        invalid_json[HEADER_LEN] = b'!';
        assert!(decode_transport(&invalid_json).is_err());
        assert!(transport_len(usize::MAX, &[0; 5]).is_err());
        assert!(transport_len(0, &[usize::MAX, 0, 0, 0, 0]).is_err());
        for json in [
            b"[]".as_slice(),
            b"{\"imu\":[{\"timestamp_us\":0,\"gyro\":[0,0,0],\"accel\":[0,0,0]}]}",
        ] {
            let mut malformed = vec![0; HEADER_LEN];
            malformed[..4].copy_from_slice(b"RMT1");
            malformed[4..8].copy_from_slice(&1u32.to_le_bytes());
            malformed[8..16].copy_from_slice(&((HEADER_LEN + json.len()) as u64).to_le_bytes());
            malformed[16..20].copy_from_slice(&(json.len() as u32).to_le_bytes());
            malformed.extend_from_slice(json);
            assert!(decode_transport(&malformed).is_err());
        }
    }
}
