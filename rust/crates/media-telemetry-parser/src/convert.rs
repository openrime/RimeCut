use std::io::Cursor;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use telemetry_parser::tags_impl::*;
use telemetry_parser::util::IMUData;
use telemetry_parser::{Input, InputOptions};

use media_telemetry_types::*;

use crate::ParseError;

pub fn to_media_telemetry(input: &Input) -> Result<MediaTelemetry, ParseError> {
    let mut result = MediaTelemetry {
        camera_brand: Some(input.camera_type()),
        camera_model: input.camera_model().cloned(),
        frame_readout_time: input.frame_readout_time(),
        ..Default::default()
    };
    extract_imu(input, &mut result);
    extract_from_tag_maps(input, &mut result);
    result.gps_sampling_rate_hz = compute_sampling_rate_hz(&result.gps_track);

    // Diagnostic: print dual lens calibration if present
    if let Some(ref dlc) = result.dual_lens_calibration {
        let p = &dlc.primary;
        let s = &dlc.secondary;
        crate::diag_info(format!(
            "DualLensCalibration extracted:\n\
             ┌── Primary ──────────────────────────────────────\n\
             │  fx={:.2} fy={:.2} cx={:.2} cy={:.2} xi={:.4}\n\
             │  radial={:?}\n\
             │  tangential={:?}\n\
             │  calib={}x{}\n\
             ├── Secondary ────────────────────────────────────\n\
             │  fx={:.2} fy={:.2} cx={:.2} cy={:.2} xi={:.4}\n\
             │  radial={:?}\n\
             │  tangential={:?}\n\
             │  calib={}x{}\n\
             └── Extrinsic q (w,x,y,z) = [{:.6}, {:.6}, {:.6}, {:.6}]",
            p.fx,
            p.fy,
            p.cx,
            p.cy,
            p.xi,
            p.radial_distortion,
            p.tangential_distortion,
            p.calib_width,
            p.calib_height,
            s.fx,
            s.fy,
            s.cx,
            s.cy,
            s.xi,
            s.radial_distortion,
            s.tangential_distortion,
            s.calib_width,
            s.calib_height,
            dlc.secondary_to_primary_q[0],
            dlc.secondary_to_primary_q[1],
            dlc.secondary_to_primary_q[2],
            dlc.secondary_to_primary_q[3],
        ));
    }

    Ok(result)
}

fn extract_imu(input: &Input, out: &mut MediaTelemetry) {
    match telemetry_parser::util::normalized_imu(input, None) {
        Ok(imu_data) => {
            let (total, gyro_samples, accel_only_samples, dropped_samples) =
                convert_imu_samples(&imu_data, &mut out.imu_samples);
            for sample in &imu_data {
                if let Some(mag) = sample.magn {
                    let timestamp_us = (sample.timestamp_ms * 1000.0) as i64;
                    out.magnetometer
                        .push(MagnetometerSample { timestamp_us, mag });
                }
            }
            crate::diag_info(format!(
                "extract_imu: normalized_imu ok, raw_samples={}, emitted_samples={}, gyro_samples={}, accel_only_samples={}, dropped_samples={}",
                total,
                out.imu_samples.len(),
                gyro_samples,
                accel_only_samples,
                dropped_samples
            ));

            if gyro_samples == 0 {
                crate::diag_warn("extract_imu: normalized_imu returned no gyro samples");
            }
        }
        Err(err) => {
            crate::diag_error(format!("extract_imu: normalized_imu failed: {:?}", err));
        }
    }
}

fn convert_imu_samples(
    imu_data: &[IMUData],
    out: &mut Vec<ImuSample>,
) -> (usize, usize, usize, usize) {
    let mut gyro_samples = 0;
    let mut accel_only_samples = 0;
    let mut dropped_samples = 0;

    for sample in imu_data {
        let timestamp_us = (sample.timestamp_ms * 1000.0) as i64;

        if let Some(gyro) = sample.gyro {
            let accel = sample.accl.unwrap_or([0.0; 3]);
            out.push(ImuSample {
                timestamp_us,
                gyro,
                accel,
            });
            gyro_samples += 1;
        } else if let Some(accel) = sample.accl {
            out.push(ImuSample {
                timestamp_us,
                gyro: [0.0; 3],
                accel,
            });
            accel_only_samples += 1;
        } else {
            dropped_samples += 1;
        }
    }

    (
        imu_data.len(),
        gyro_samples,
        accel_only_samples,
        dropped_samples,
    )
}

pub fn extract_standard_telemetry_from_tag_map(
    tags: &GroupedTagMap,
    camera_type: &str,
    exposure_timestamp_scale: f64,
    out: &mut MediaTelemetry,
) {
    extract_gps(tags, &mut out.gps_track);
    extract_exposure(tags, &mut out.exposure_track, exposure_timestamp_scale);
    extract_quaternions(tags, &mut out.quaternions);
    if out.magnetometer.is_empty() {
        extract_magnetometer(tags, &mut out.magnetometer);
    }
    extract_telemetry_metadata_from_tag_map(tags, camera_type, out);
}

/// Extract standard metadata without assigning container-specific sensor timestamps.
pub fn extract_telemetry_metadata_from_tag_map(
    tags: &GroupedTagMap,
    camera_type: &str,
    out: &mut MediaTelemetry,
) {
    if out.lens_profile.is_none() {
        out.lens_profile = extract_lens(tags);
    }
    if out.frame_readout_time.is_none() {
        out.frame_readout_time = extract_frame_readout_time_from_lens_json(tags);
    }
    if out.in_camera_stabilizer.is_none() {
        out.in_camera_stabilizer = extract_in_camera_stabilizer(tags);
    }
    if out.dual_lens_calibration.is_none() {
        out.dual_lens_calibration = extract_dual_lens(tags, camera_type);
    }
    extract_frame_exposure(tags, &mut out.frame_exposure);
}

fn is_gpmf_metadata_key(key: &[u8; 4]) -> bool {
    matches!(
        key,
        b"ORIN"
            | b"ORIO"
            | b"SCAL"
            | b"SIUN"
            | b"UNIT"
            | b"STNM"
            | b"MTRX"
            | b"STMP"
            | b"TSMP"
            | b"TMPC"
            | b"TYPE"
            | b"DVNM"
            | b"TICK"
            | b"TOCK"
            | b"EMPT"
            | b"GPSU"
            | b"GPSF"
            | b"GPSP"
            | b"GPSA"
    )
}

fn reorder_strm_klvs(strm_slice: &[u8]) -> Vec<u8> {
    if strm_slice.len() < 8 || &strm_slice[0..4] != b"STRM" || strm_slice[4] != 0 {
        return strm_slice.to_vec();
    }
    let strm_payload = &strm_slice[8..];
    let mut metadata_klvs = Vec::new();
    let mut data_klvs = Vec::new();

    let mut off = 0;
    while off + 8 <= strm_payload.len() {
        let key: [u8; 4] = match strm_payload[off..off + 4].try_into() {
            Ok(k) => k,
            Err(_) => break,
        };
        let struct_size = strm_payload[off + 5] as usize;
        let repeat = match strm_payload[off + 6..off + 8].try_into() {
            Ok(b) => u16::from_be_bytes(b) as usize,
            Err(_) => break,
        };
        let total = struct_size * repeat;
        let pad = (4 - (total % 4)) % 4;
        let full_len = 8 + total + pad;
        if off + full_len > strm_payload.len() {
            break;
        }
        let klv = &strm_payload[off..off + full_len];
        if is_gpmf_metadata_key(&key) {
            metadata_klvs.extend_from_slice(klv);
        } else {
            data_klvs.extend_from_slice(klv);
        }
        off += full_len;
    }

    if off < strm_payload.len() {
        data_klvs.extend_from_slice(&strm_payload[off..]);
    }

    if data_klvs.is_empty() || metadata_klvs.is_empty() {
        return strm_slice.to_vec();
    }

    let mut out = Vec::with_capacity(strm_slice.len());
    out.extend_from_slice(&strm_slice[0..8]);
    out.extend_from_slice(&metadata_klvs);
    out.extend_from_slice(&data_klvs);
    out
}

fn normalize_parsed_strm_map(map: &mut GroupedTagMap) {
    let magn_native = u32::from_be_bytes(*b"MAGN");
    let magn_unknown = TagId::Unknown(magn_native);

    if !map.contains_key(&GroupId::Magnetometer) {
        let key_to_move = map.iter().find_map(|(gid, group_map)| {
            if group_map
                .values()
                .any(|t| t.description == "MAGN" || t.native_id == Some(magn_native))
            {
                Some(gid.clone())
            } else {
                None
            }
        });
        if let Some(old_gid) = key_to_move {
            if let Some(group_map) = map.remove(&old_gid) {
                map.insert(GroupId::Magnetometer, group_map);
            }
        }
    }

    if let Some(mag_map) = map.get_mut(&GroupId::Magnetometer) {
        if !mag_map.contains_key(&TagId::Data) {
            if let Some(mag_tag) = mag_map
                .get(&magn_unknown)
                .or_else(|| {
                    mag_map
                        .values()
                        .find(|t| t.description == "MAGN" || t.native_id == Some(magn_native))
                })
                .cloned()
            {
                let mut data_tag = mag_tag;
                data_tag.id = TagId::Data;
                mag_map.insert(TagId::Data, data_tag);
            }
        }
    }

    let cori_native = u32::from_be_bytes(*b"CORI");
    if !map.contains_key(&GroupId::CameraOrientation) {
        let key_to_move = map.iter().find_map(|(gid, group_map)| {
            if group_map
                .values()
                .any(|t| t.description == "CORI" || t.native_id == Some(cori_native))
            {
                Some(gid.clone())
            } else {
                None
            }
        });
        if let Some(old_gid) = key_to_move {
            if let Some(group_map) = map.remove(&old_gid) {
                map.insert(GroupId::CameraOrientation, group_map);
            }
        }
    }

    let gps5_native = u32::from_be_bytes(*b"GPS5");
    let gps9_native = u32::from_be_bytes(*b"GPS9");
    if !map.contains_key(&GroupId::GPS) {
        let key_to_move = map.iter().find_map(|(gid, group_map)| {
            if group_map.values().any(|t| {
                t.description == "GPS9"
                    || t.description == "GPS5"
                    || t.native_id == Some(gps9_native)
                    || t.native_id == Some(gps5_native)
            }) {
                Some(gid.clone())
            } else {
                None
            }
        });
        if let Some(old_gid) = key_to_move {
            if let Some(group_map) = map.remove(&old_gid) {
                map.insert(GroupId::GPS, group_map);
            }
        }
    }

    if let Some(gps_map) = map.get_mut(&GroupId::GPS) {
        if !gps_map.contains_key(&TagId::Data) {
            if let Some(gps_tag) = gps_map
                .get(&TagId::Unknown(gps9_native))
                .or_else(|| gps_map.get(&TagId::Unknown(gps5_native)))
                .or_else(|| {
                    gps_map.values().find(|t| {
                        t.description == "GPS9"
                            || t.description == "GPS5"
                            || t.native_id == Some(gps9_native)
                            || t.native_id == Some(gps5_native)
                    })
                })
                .cloned()
            {
                let mut data_tag = gps_tag;
                data_tag.id = TagId::Data;
                gps_map.insert(TagId::Data, data_tag);
            }
        }
    }
}

/// Decode raw GPMF DEVC payload into per-STRM tag maps, preserving stream association
/// when multiple STRM containers of the same GroupId exist in a single DEVC.
pub fn parse_gpmf_strm_tag_maps(devc_payload: &[u8]) -> Vec<GroupedTagMap> {
    let mut streams = Vec::new();
    let payload =
        if devc_payload.len() >= 8 && &devc_payload[0..4] == b"DEVC" && devc_payload[4] == 0 {
            &devc_payload[8..]
        } else {
            devc_payload
        };

    let mut off = 0;
    while off + 8 <= payload.len() {
        let key: [u8; 4] = match payload[off..off + 4].try_into() {
            Ok(k) => k,
            Err(_) => break,
        };
        let type_char = payload[off + 4];
        let struct_size = payload[off + 5] as usize;
        let repeat = match payload[off + 6..off + 8].try_into() {
            Ok(bytes) => u16::from_be_bytes(bytes) as usize,
            Err(_) => break,
        };
        let total = struct_size * repeat;
        let pad = (4 - (total % 4)) % 4;
        let full_len = 8 + total + pad;
        if off + full_len > payload.len() {
            break;
        }

        if type_char == 0 && &key == b"STRM" {
            let strm_slice = &payload[off..off + full_len];
            let strm_reordered = reorder_strm_klvs(strm_slice);
            let strm_len = strm_reordered.len();

            let mut devc_buf = Vec::with_capacity(8 + strm_len);
            devc_buf.extend_from_slice(b"DEVC");
            devc_buf.push(0); // type 0 = container
            if strm_len % 4 == 0 && strm_len / 4 <= 65535 {
                devc_buf.push(4);
                devc_buf.extend_from_slice(&((strm_len / 4) as u16).to_be_bytes());
            } else if strm_len <= 65535 {
                devc_buf.push(1);
                devc_buf.extend_from_slice(&(strm_len as u16).to_be_bytes());
            } else {
                devc_buf.push(4);
                devc_buf.extend_from_slice(&65535u16.to_be_bytes());
            }
            devc_buf.extend_from_slice(&strm_reordered);

            let mut cursor = Cursor::new(&devc_buf);
            if let Ok(input) = telemetry_parser::Input::from_stream_with_options(
                &mut cursor,
                devc_buf.len() as u64,
                "stream.gpmf",
                |_| {},
                Arc::new(AtomicBool::new(false)),
                InputOptions::default(),
            ) {
                if let Some(mut samples) = input.samples {
                    let map = if samples.len() > 1 {
                        let s1 = samples.remove(1).tag_map;
                        let s0 = samples.remove(0).tag_map;
                        match (s0, s1) {
                            (Some(m0), Some(mut m1)) => {
                                if !m1.contains_key(&GroupId::GPS) && m0.contains_key(&GroupId::GPS)
                                {
                                    if let Some(gps_grp) = m0.get(&GroupId::GPS) {
                                        m1.insert(GroupId::GPS, gps_grp.clone());
                                    }
                                }
                                Some(m1)
                            }
                            (_, Some(m1)) => Some(m1),
                            (Some(m0), None) => Some(m0),
                            (None, None) => None,
                        }
                    } else {
                        samples.pop().and_then(|s| s.tag_map)
                    };
                    if let Some(mut m) = map {
                        normalize_parsed_strm_map(&mut m);
                        streams.push(m);
                    }
                }
            }
        }

        off += full_len;
    }

    streams
}

fn extract_from_tag_maps(input: &Input, out: &mut MediaTelemetry) {
    let samples = match input.samples {
        Some(ref s) => s,
        None => return,
    };
    let exposure_timestamp_scale = if input.camera_type() == "Insta360" {
        1_000_000.0
    } else {
        1000.0
    };

    for sample in samples {
        let tag_map = match sample.tag_map {
            Some(ref m) => m,
            None => continue,
        };

        extract_standard_telemetry_from_tag_map(
            tag_map,
            &input.camera_type(),
            exposure_timestamp_scale,
            out,
        );
        if out.imu_orientation.is_none() {
            out.imu_orientation = extract_imu_orientation(input, tag_map);
        }
    }
}

pub fn extract_frame_exposure(
    tags: &GroupedTagMap,
    out: &mut Vec<media_telemetry_types::FrameExposure>,
) {
    let group = match tags.get(&GroupId::Default) {
        Some(g) => g,
        None => return,
    };
    let tag_desc = match group.get(&TagId::Custom("FrameExposure".into())) {
        Some(t) => t,
        None => return,
    };
    if let TagValue::Json(v) = &tag_desc.value {
        let json = v.get();
        if let Some(arr) = json.as_array() {
            for item in arr {
                out.push(media_telemetry_types::FrameExposure {
                    timestamp_us: item
                        .get("timestamp_us")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0),
                    frame_index: item
                        .get("frame_index")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    exposure_time_ms: item
                        .get("exposure_time_ms")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0),
                    iso: item.get("iso").and_then(|v| v.as_f64()).unwrap_or(0.0),
                });
            }
        }
    }
}

fn extract_imu_orientation(input: &Input, tags: &GroupedTagMap) -> Option<String> {
    let map = tags.get(&GroupId::Gyroscope)?;
    let raw = map
        .get_t(TagId::Orientation)
        .and_then(|v: &String| (v.len() == 3).then(|| v.clone()))
        .unwrap_or_else(|| "XYZ".into());
    Some(input.normalize_imu_orientation(raw))
}
/// 支持的相机：
/// - DJI: `GroupId::Default / TagId::Metadata` JSON 中 `eis_status.status`
///   (0=OFF, 1=RockSteady, 2=HorizonSteady, 3=Hyper, ...)
/// - Insta360: `GroupId::Default / TagId::Metadata` JSON 中 `is_flowstate_online` = true
/// - GoPro: `GroupId::Default / TagId::Unknown(0x45495341)` ("EISA") = "Y" 表示 HyperSmooth 已启用
/// - Sony/Canon: `GroupId::Default / TagId::ImageStabilizer` bool
pub fn extract_in_camera_stabilizer(tags: &GroupedTagMap) -> Option<String> {
    if let Some(map) = tags.get(&GroupId::Default) {
        // DJI: eis_status in clip_meta Metadata JSON
        if let Some(tag) = map.get(&TagId::Metadata) {
            if let TagValue::Json(v) = &tag.value {
                let json = v.get();
                if let Some(status) = json.get("eis_status").and_then(|e| e.get("status")) {
                    let code = status.as_i64().or_else(|| {
                        status.as_str().and_then(|s| match s {
                            "EIS_OFF" => Some(0),
                            "EIS_ROCK_STEADY" => Some(1),
                            "EIS_HORIZON_STEADY" => Some(2),
                            "EIS_HYPER" => Some(3),
                            "EIS_TRADEOFF" => Some(4),
                            "EIS_HORIZON_BALANCING" => Some(5),
                            "EIS_DEEPSPACE" => Some(6),
                            "EIS_OFF_WITH_CROP" => Some(7),
                            "EIS_HORIZON_CORRECTION" => Some(8),
                            "EIS_RS_AUTO" => Some(9),
                            _ => None,
                        })
                    });
                    if let Some(code) = code {
                        let name = match code {
                            0 | 7 => return None, // EIS_OFF / EIS_OFF_WITH_CROP
                            1 => "RockSteady",
                            2 => "HorizonSteady",
                            3 => "EIS Hyper",
                            4 => "EIS Tradeoff",
                            5 => "HorizonBalancing",
                            6 => "DeepSpace",
                            8 => "HorizonCorrection",
                            9 => "RockSteady Auto",
                            _ => "EIS",
                        };
                        return Some(name.to_string());
                    }
                }

                // Insta360: is_flowstate_online in ExtraMetadata JSON
                if json.get("is_flowstate_online").and_then(|v| v.as_bool()) == Some(true) {
                    return Some("FlowState".to_string());
                }
            }
        }

        // GoPro: EISA tag (0x45495341), "Y" = HyperSmooth enabled
        if let Some(tag) = map.get(&TagId::Unknown(0x45495341)) {
            if let TagValue::String(v) = &tag.value {
                if v.get() == "Y" {
                    return Some("HyperSmooth".to_string());
                }
            }
        }

        // Sony / Canon: ImageStabilizer bool
        if let Some(tag) = map.get(&TagId::ImageStabilizer) {
            if let TagValue::bool(v) = &tag.value {
                if *v.get() {
                    return Some("OIS".to_string());
                }
            }
        }
    }

    None
}

/// Extract GPS samples from the parser's tag map.
///
/// We deliberately KEEP unlocked (`!is_acquired`) rows here. Each row
/// occupies its slot in the GPS stream's video-timeline coverage;
/// dropping them shifts every subsequent sample's implicit position
/// under progress-based indexing (`index = elapsed × rate`), which
/// breaks marker↔playhead sync. Consumers should skip unlocked rows
/// for display (search backward to the nearest acquired neighbour).
pub fn extract_gps(tags: &GroupedTagMap, out: &mut Vec<GpsPoint>) {
    // GPS5/GPS9 remain raw upstream tags. Their units, DOP and fix policy
    // belong to this public conversion boundary, shared by files and STRM.
    if crate::gopro_gps::extract(tags, out) {
        return;
    }
    let gps_map = match tags.get(&GroupId::GPS) {
        Some(m) => m,
        None => return,
    };

    let data_tag = match gps_map.get(&TagId::Data) {
        Some(t) => t,
        None => return,
    };

    if let TagValue::Vec_GpsData(arr) = &data_tag.value {
        for gps in arr.get() {
            out.push(GpsPoint {
                timestamp_us: (gps.unix_timestamp * 1_000_000.0) as i64,
                lat: gps.lat,
                lon: gps.lon,
                alt: gps.altitude,
                speed: if gps.speed.is_finite() && gps.speed >= 0.0 {
                    Some(gps.speed / 3.6)
                } else {
                    None
                },
                dop: None,
                is_acquired: gps.is_acquired,
            });
        }
    }
}
/// Decode a standard GPMF STRM container or payload into GpsPoint samples.
///
/// Exposes standard GPS decoding for callers (e.g. extension parsers) without duplicating
/// GPMF KLV parsing or GPS9/GPS5 scaling logic.
/// Returns an error on malformed GPS payloads to avoid silent success where GPS was expected.
fn validate_gpmf_stream(buf: &[u8]) -> Result<(), ParseError> {
    validate_gpmf_stream_depth(buf, 0)
}

fn validate_gpmf_stream_depth(buf: &[u8], depth: usize) -> Result<(), ParseError> {
    if depth > 64 {
        return Err(ParseError::MalformedData(
            "Exceeded maximum GPMF container nesting depth".into(),
        ));
    }
    if buf.is_empty() {
        return Ok(());
    }
    let mut off = 0;
    while off < buf.len() {
        if off + 8 > buf.len() {
            return Err(ParseError::MalformedData(format!(
                "Truncated KLV header at offset {} (remaining {} bytes < 8)",
                off,
                buf.len() - off
            )));
        }
        let key = [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]];
        let type_char = buf[off + 4];
        let struct_size = buf[off + 5] as usize;
        let repeat = u16::from_be_bytes([buf[off + 6], buf[off + 7]]) as usize;
        let total = struct_size * repeat;
        let pad = (4 - (total % 4)) % 4;
        let full_len = 8 + total + pad;

        if off + full_len > buf.len() {
            return Err(ParseError::MalformedData(format!(
                "Truncated KLV payload for {:?} at offset {}: needed {} bytes, have {}",
                std::str::from_utf8(&key).unwrap_or("????"),
                off,
                full_len,
                buf.len() - off
            )));
        }

        let klv_payload = &buf[off + 8..off + 8 + total];

        if type_char == 0 {
            // Container (e.g. DEVC or STRM): validate nested KLVs
            if &key == b"STRM" {
                validate_strm_gps_and_scal(klv_payload)?;
            }
            validate_gpmf_stream_depth(klv_payload, depth + 1)?;
        } else if &key == b"GPS9" {
            if type_char != b'l' && type_char != b'?' {
                return Err(ParseError::MalformedData(format!(
                    "Unsupported GPS9 type char '{}'",
                    type_char as char
                )));
            }
            if type_char == b'?' && repeat == 1 {
                return Err(ParseError::MalformedData(
                    "Unsupported GPS9 single repeat with custom TYPE".into(),
                ));
            }
            if type_char == b'l' && struct_size != 36 {
                return Err(ParseError::MalformedData(format!(
                    "Invalid GPS9 struct_size: expected 36, got {}",
                    struct_size
                )));
            }
            if repeat == 0 {
                return Err(ParseError::MalformedData("GPS9 has 0 repeat count".into()));
            }
        } else if &key == b"GPS5" {
            if type_char != b'l' && type_char != b'?' {
                return Err(ParseError::MalformedData(format!(
                    "Unsupported GPS5 type char '{}'",
                    type_char as char
                )));
            }
            if type_char == b'?' && repeat == 1 {
                return Err(ParseError::MalformedData(
                    "Unsupported GPS5 single repeat with custom TYPE".into(),
                ));
            }
            if type_char == b'l' && struct_size != 20 {
                return Err(ParseError::MalformedData(format!(
                    "Invalid GPS5 struct_size: expected 20, got {}",
                    struct_size
                )));
            }
            if repeat == 0 {
                return Err(ParseError::MalformedData("GPS5 has 0 repeat count".into()));
            }
        } else if &key == b"SCAL" {
            match type_char {
                b's' => {
                    if struct_size != 2 || klv_payload.len() % 2 != 0 {
                        return Err(ParseError::MalformedData(
                            "SCAL i16 malformed payload".into(),
                        ));
                    }
                    for chunk in klv_payload.chunks_exact(2) {
                        let val = i16::from_be_bytes([chunk[0], chunk[1]]);
                        if val <= 0 {
                            return Err(ParseError::MalformedData(format!(
                                "SCAL contains non-positive value {}",
                                val
                            )));
                        }
                    }
                }
                b'S' => {
                    if struct_size != 2 || klv_payload.len() % 2 != 0 {
                        return Err(ParseError::MalformedData(
                            "SCAL u16 malformed payload".into(),
                        ));
                    }
                    for chunk in klv_payload.chunks_exact(2) {
                        let val = u16::from_be_bytes([chunk[0], chunk[1]]);
                        if val == 0 {
                            return Err(ParseError::MalformedData(
                                "SCAL contains zero value".into(),
                            ));
                        }
                    }
                }
                b'l' => {
                    if struct_size != 4 || klv_payload.len() % 4 != 0 {
                        return Err(ParseError::MalformedData(
                            "SCAL i32 malformed payload".into(),
                        ));
                    }
                    for chunk in klv_payload.chunks_exact(4) {
                        let val = i32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                        if val <= 0 {
                            return Err(ParseError::MalformedData(format!(
                                "SCAL contains non-positive value {}",
                                val
                            )));
                        }
                    }
                }
                b'L' => {
                    if struct_size != 4 || klv_payload.len() % 4 != 0 {
                        return Err(ParseError::MalformedData(
                            "SCAL u32 malformed payload".into(),
                        ));
                    }
                    for chunk in klv_payload.chunks_exact(4) {
                        let val = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                        if val == 0 {
                            return Err(ParseError::MalformedData(
                                "SCAL contains zero value".into(),
                            ));
                        }
                    }
                }
                _ => {
                    return Err(ParseError::MalformedData(format!(
                        "Unsupported SCAL type char '{}'",
                        type_char as char
                    )));
                }
            }
        }

        off += full_len;
    }
    Ok(())
}

fn validate_strm_gps_and_scal(strm_payload: &[u8]) -> Result<(), ParseError> {
    let mut off = 0;
    let mut is_gps9 = false;
    let mut is_gps5 = false;
    let mut scal_info: Option<(u8, u8, usize, &[u8])> = None;

    while off + 8 <= strm_payload.len() {
        let key = [
            strm_payload[off],
            strm_payload[off + 1],
            strm_payload[off + 2],
            strm_payload[off + 3],
        ];
        let type_char = strm_payload[off + 4];
        let struct_size = strm_payload[off + 5] as usize;
        let repeat = u16::from_be_bytes([strm_payload[off + 6], strm_payload[off + 7]]) as usize;
        let total = struct_size * repeat;
        let pad = (4 - (total % 4)) % 4;
        let full_len = 8 + total + pad;
        if off + full_len > strm_payload.len() {
            break;
        }

        let payload = &strm_payload[off + 8..off + 8 + total];
        if &key == b"GPS9" {
            is_gps9 = true;
        } else if &key == b"GPS5" {
            is_gps5 = true;
        } else if &key == b"SCAL" {
            scal_info = Some((type_char, struct_size as u8, repeat, payload));
        }

        off += full_len;
    }

    if let Some((type_char, struct_size, repeat, payload)) = scal_info {
        if is_gps9 {
            if repeat == 1 {
                return Err(ParseError::MalformedData(
                    "Unsupported scalar SCAL for GPS9: expected 9 column scales".into(),
                ));
            }
            if repeat != 9 {
                return Err(ParseError::MalformedData(format!(
                    "Invalid SCAL cardinality for GPS9: expected 9, got {}",
                    repeat
                )));
            }
            // Column 5 (days) and Column 8 (fix) scale must be 1
            let (days_scale, fix_scale) = match (type_char, struct_size) {
                (b'l', 4) if payload.len() >= 36 => {
                    let d =
                        i32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]);
                    let f =
                        i32::from_be_bytes([payload[32], payload[33], payload[34], payload[35]]);
                    (d as i64, f as i64)
                }
                (b'L', 4) if payload.len() >= 36 => {
                    let d =
                        u32::from_be_bytes([payload[20], payload[21], payload[22], payload[23]]);
                    let f =
                        u32::from_be_bytes([payload[32], payload[33], payload[34], payload[35]]);
                    (d as i64, f as i64)
                }
                (b's', 2) if payload.len() >= 18 => {
                    let d = i16::from_be_bytes([payload[10], payload[11]]);
                    let f = i16::from_be_bytes([payload[16], payload[17]]);
                    (d as i64, f as i64)
                }
                (b'S', 2) if payload.len() >= 18 => {
                    let d = u16::from_be_bytes([payload[10], payload[11]]);
                    let f = u16::from_be_bytes([payload[16], payload[17]]);
                    (d as i64, f as i64)
                }
                _ => (1, 1),
            };
            if days_scale != 1 || fix_scale != 1 {
                return Err(ParseError::MalformedData(format!(
                    "GPS9 SCAL days/fix scale must be 1, got days={} fix={}",
                    days_scale, fix_scale
                )));
            }
        } else if is_gps5 {
            if repeat == 1 {
                return Err(ParseError::MalformedData(
                    "Unsupported scalar SCAL for GPS5: expected 5 column scales".into(),
                ));
            }
            if repeat != 5 {
                return Err(ParseError::MalformedData(format!(
                    "Invalid SCAL cardinality for GPS5: expected 5, got {}",
                    repeat
                )));
            }
        }
    }

    Ok(())
}

/// Decode a standard GPMF STRM container or payload into GpsPoint samples.
///
/// Exposes standard GPS decoding for callers (e.g. extension parsers) without duplicating
/// GPMF KLV parsing or GPS9/GPS5 scaling logic.
/// Returns an error on malformed GPS payloads to avoid silent success where GPS was expected.
pub fn extract_gps_from_strm(strm_payload: &[u8]) -> Result<Vec<GpsPoint>, ParseError> {
    if strm_payload.is_empty() {
        return Ok(Vec::new());
    }

    // Strict structural KLV boundary and tag validation before calling upstream
    validate_gpmf_stream(strm_payload)?;
    if !strm_payload.starts_with(b"STRM") && !strm_payload.starts_with(b"DEVC") {
        validate_strm_gps_and_scal(strm_payload)?;
    }
    let payload = if strm_payload.starts_with(b"STRM") || strm_payload.starts_with(b"DEVC") {
        strm_payload.to_vec()
    } else {
        let mut strm = Vec::with_capacity(8 + strm_payload.len());
        strm.extend_from_slice(b"STRM");
        strm.push(0);
        let len = strm_payload.len();
        if len % 4 == 0 && len / 4 <= 65535 {
            strm.push(4);
            strm.extend_from_slice(&((len / 4) as u16).to_be_bytes());
        } else if len <= 65535 {
            strm.push(1);
            strm.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            strm.push(4);
            strm.extend_from_slice(&65535u16.to_be_bytes());
        }
        strm.extend_from_slice(strm_payload);
        strm
    };

    let maps = parse_gpmf_strm_tag_maps(&payload);
    let mut points = Vec::new();
    for map in &maps {
        extract_gps(map, &mut points);
    }

    let has_gps = maps.iter().any(|m| {
        m.get(&GroupId::GPS).is_some_and(|gm| {
            gm.values()
                .any(|t| t.description == "GPS9" || t.description == "GPS5")
        })
    }) || strm_payload
        .windows(4)
        .any(|w| w == b"GPS9" || w == b"GPS5");

    if has_gps && points.is_empty() {
        return Err(ParseError::MalformedData(
            "GPS stream present but malformed; 0 valid samples decoded".into(),
        ));
    }

    Ok(points)
}

/// Effective sampling rate of a timestamped stream, from the median
/// inter-sample delta.
///
/// Median (not mean) is robust to:
///   - Pre-lock rows whose `unix_timestamp` may be 0 (huge negative
///     first delta after the receiver initializes).
///   - Occasional lost-fix bursts (short streams of 0-delta rows).
///   - The trailing sample whose delta to a non-existent successor
///     doesn't exist.
///
/// Returns `None` if the stream has fewer than 2 samples or every
/// delta is non-positive.
pub fn compute_sampling_rate_hz(gps: &[GpsPoint]) -> Option<f64> {
    if gps.len() < 2 {
        return None;
    }
    let mut deltas: Vec<i64> = gps
        .windows(2)
        .map(|w| w[1].timestamp_us - w[0].timestamp_us)
        .filter(|d| *d > 0)
        .collect();
    if deltas.is_empty() {
        return None;
    }
    deltas.sort_unstable();
    let median_us = deltas[deltas.len() / 2] as f64;
    if median_us <= 0.0 {
        return None;
    }
    Some(1_000_000.0 / median_us)
}

pub fn extract_magnetometer(tags: &GroupedTagMap, out: &mut Vec<MagnetometerSample>) {
    let mag_map = match tags.get(&GroupId::Magnetometer) {
        Some(m) => m,
        None => return,
    };
    let magn_native = u32::from_be_bytes(*b"MAGN");
    if let Some(data_tag) = mag_map
        .get(&TagId::Data)
        .or_else(|| mag_map.get(&TagId::Unknown(magn_native)))
        .or_else(|| {
            mag_map
                .values()
                .find(|t| t.description == "MAGN" || t.native_id == Some(magn_native))
        })
    {
        if let TagValue::Vec_TimeVector3_f64(arr) = &data_tag.value {
            for tv in arr.get() {
                out.push(MagnetometerSample {
                    timestamp_us: (tv.t * 1_000_000.0) as i64,
                    mag: [tv.x, tv.y, tv.z],
                });
            }
            return;
        }
    }
    let vectors = extract_sensor_samples(tags, &GroupId::Magnetometer);
    for mag in vectors {
        out.push(MagnetometerSample {
            timestamp_us: 0,
            mag,
        });
    }
}

fn mtrx_to_orientation(mtrx: &[f32]) -> Option<String> {
    if mtrx.len() != 9 {
        return None;
    }
    let mut s = String::with_capacity(3);
    for x in 0..3 {
        let ch = if mtrx[x * 3] > 0.5 {
            'X'
        } else if mtrx[x * 3] < -0.5 {
            'x'
        } else if mtrx[x * 3 + 1] > 0.5 {
            'Y'
        } else if mtrx[x * 3 + 1] < -0.5 {
            'y'
        } else if mtrx[x * 3 + 2] > 0.5 {
            'Z'
        } else if mtrx[x * 3 + 2] < -0.5 {
            'z'
        } else {
            return None;
        };
        s.push(ch);
    }
    Some(s)
}

fn orientations_to_matrix(orin: &str, orio: &str) -> Option<Vec<f32>> {
    let orin = orin.trim_end_matches('\0');
    let orio = orio.trim_end_matches('\0');
    if orin.is_empty() || orin.len() != orio.len() {
        return None;
    }
    Some(
        orio.chars()
            .flat_map(|o| {
                orin.chars().map(move |i| {
                    if i == o {
                        1.0
                    } else if i.eq_ignore_ascii_case(&o) {
                        -1.0
                    } else {
                        0.0
                    }
                })
            })
            .collect(),
    )
}

fn orientation_from_orin_orio(orin: &str, orio: &str) -> Option<String> {
    let m = orientations_to_matrix(orin, orio)?;
    mtrx_to_orientation(&m)
}

fn parse_scale_3(map: &TagMap) -> [f64; 3] {
    let Some(t) = map.get(&TagId::Scale) else {
        return [1.0; 3];
    };
    match &t.value {
        TagValue::i8(v) => [*v.get() as f64; 3],
        TagValue::u8(v) => [*v.get() as f64; 3],
        TagValue::i16(v) => [*v.get() as f64; 3],
        TagValue::u16(v) => [*v.get() as f64; 3],
        TagValue::i32(v) => [*v.get() as f64; 3],
        TagValue::u32(v) => [*v.get() as f64; 3],
        TagValue::f32(v) => [*v.get() as f64; 3],
        TagValue::f64(v) => [*v.get(); 3],
        TagValue::Vec_i8(v) => scale_slice_to_3(v.get()),
        TagValue::Vec_u8(v) => scale_slice_to_3(v.get()),
        TagValue::Vec_i16(v) => scale_slice_to_3(v.get()),
        TagValue::Vec_u16(v) => scale_slice_to_3(v.get()),
        TagValue::Vec_i32(v) => scale_slice_to_3(v.get()),
        TagValue::Vec_u32(v) => scale_slice_to_3(v.get()),
        TagValue::Vec_f32(v) => scale_slice_to_3(v.get()),
        TagValue::Vec_f64(v) => scale_slice_to_3(v.get()),
        _ => [1.0; 3],
    }
}

fn scale_slice_to_3<T: Copy + Into<f64>>(slice: &[T]) -> [f64; 3] {
    if slice.len() >= 3 {
        let s0 = slice[0].into();
        let s1 = slice[1].into();
        let s2 = slice[2].into();
        [
            if s0.abs() > 1e-12 { s0 } else { 1.0 },
            if s1.abs() > 1e-12 { s1 } else { 1.0 },
            if s2.abs() > 1e-12 { s2 } else { 1.0 },
        ]
    } else if let Some(&first) = slice.first() {
        let val = first.into();
        let s = if val.abs() > 1e-12 { val } else { 1.0 };
        [s; 3]
    } else {
        [1.0; 3]
    }
}

/// Extract normalized and oriented sensor 3-vectors from a GroupedTagMap for any sensor group.
pub fn extract_sensor_samples(tag_map: &GroupedTagMap, group: &GroupId) -> Vec<[f64; 3]> {
    let map = match tag_map.get(group) {
        Some(m) => m,
        None => return Vec::new(),
    };
    let raw2unit = parse_scale_3(map);
    let unit2scale = match map.get_t(TagId::Unit) as Option<&String> {
        Some(u) => match u.as_str() {
            "rad/s" => 180.0 / std::f64::consts::PI,
            "g" => 9.80665,
            _ => 1.0,
        },
        None => {
            if group == &GroupId::Gyroscope {
                180.0 / std::f64::consts::PI
            } else {
                1.0
            }
        }
    };
    let io_derived: String;
    let io = match map.get_t(TagId::Orientation) as Option<&String> {
        Some(v) if v.len() == 3 => v.as_bytes(),
        _ => {
            if let (Some(orin), Some(orio)) = (
                map.get_t(TagId::OrientationIn) as Option<&String>,
                map.get_t(TagId::OrientationOut) as Option<&String>,
            ) {
                if let Some(o) = orientation_from_orin_orio(orin, orio) {
                    io_derived = o;
                    io_derived.as_bytes()
                } else {
                    b"XYZ"
                }
            } else if let Some(m) = map.get_t(TagId::Matrix) as Option<&Vec<Vec<f32>>> {
                if let Some(first) = m.first() {
                    if let Some(o) = mtrx_to_orientation(first) {
                        io_derived = o;
                        io_derived.as_bytes()
                    } else {
                        b"XYZ"
                    }
                } else {
                    b"XYZ"
                }
            } else if let Some(orin) = map.get_t(TagId::OrientationIn) as Option<&String> {
                let orin_clean = orin.trim_end_matches('\0');
                if let Some(o) = orientation_from_orin_orio(orin_clean, "XYZ") {
                    io_derived = o;
                    io_derived.as_bytes()
                } else {
                    b"XYZ"
                }
            } else {
                b"XYZ"
            }
        }
    };
    let magn_native = u32::from_be_bytes(*b"MAGN");
    let data_tag = map
        .get(&TagId::Data)
        .or_else(|| {
            if group == &GroupId::Magnetometer {
                map.get(&TagId::Unknown(magn_native)).or_else(|| {
                    map.values()
                        .find(|t| t.description == "MAGN" || t.native_id == Some(magn_native))
                })
            } else {
                None
            }
        })
        .or_else(|| {
            map.values().find(|t| {
                matches!(
                    t.value,
                    TagValue::Vec_Vector3_f64(_)
                        | TagValue::Vec_Vector3_f32(_)
                        | TagValue::Vec_Vector3_i16(_)
                        | TagValue::Vec_Vector3_i32(_)
                        | TagValue::Vec_TimeVector3_f64(_)
                        | TagValue::Vec_TimeVector3_f32(_)
                        | TagValue::Vec_Vec_f64(_)
                        | TagValue::Vec_Vec_f32(_)
                        | TagValue::Vec_Vec_i16(_)
                        | TagValue::Vec_Vec_i32(_)
                        | TagValue::Vec_f64(_)
                        | TagValue::Vec_f32(_)
                        | TagValue::Vec_i16(_)
                        | TagValue::Vec_i32(_)
                )
            })
        });
    let data_tag = match data_tag {
        Some(t) => t,
        None => return Vec::new(),
    };
    let scale_and_orient = |x: f64, y: f64, z: f64| -> [f64; 3] {
        let sx = (x / raw2unit[0]) * unit2scale;
        let sy = (y / raw2unit[1]) * unit2scale;
        let sz = (z / raw2unit[2]) * unit2scale;
        let itm = Vector3 {
            x: sx,
            y: sy,
            z: sz,
        }
        .orient(io);
        [itm.x, itm.y, itm.z]
    };
    match &data_tag.value {
        TagValue::Vec_Vector3_f64(arr) => arr
            .get()
            .iter()
            .map(|v| scale_and_orient(v.x, v.y, v.z))
            .collect(),
        TagValue::Vec_Vector3_f32(arr) => arr
            .get()
            .iter()
            .map(|v| scale_and_orient(v.x as f64, v.y as f64, v.z as f64))
            .collect(),
        TagValue::Vec_Vector3_i16(arr) => arr
            .get()
            .iter()
            .map(|v| scale_and_orient(v.x as f64, v.y as f64, v.z as f64))
            .collect(),
        TagValue::Vec_Vector3_i32(arr) => arr
            .get()
            .iter()
            .map(|v| scale_and_orient(v.x as f64, v.y as f64, v.z as f64))
            .collect(),
        TagValue::Vec_TimeVector3_f64(arr) => arr
            .get()
            .iter()
            .map(|v| scale_and_orient(v.x, v.y, v.z))
            .collect(),
        TagValue::Vec_TimeVector3_f32(arr) => arr
            .get()
            .iter()
            .map(|v| scale_and_orient(v.x as f64, v.y as f64, v.z as f64))
            .collect(),
        TagValue::Vec_Vec_f64(arr) => arr
            .get()
            .iter()
            .filter_map(|row| {
                if row.len() >= 3 {
                    Some(scale_and_orient(row[0], row[1], row[2]))
                } else {
                    None
                }
            })
            .collect(),
        TagValue::Vec_Vec_f32(arr) => arr
            .get()
            .iter()
            .filter_map(|row| {
                if row.len() >= 3 {
                    Some(scale_and_orient(
                        row[0] as f64,
                        row[1] as f64,
                        row[2] as f64,
                    ))
                } else {
                    None
                }
            })
            .collect(),
        TagValue::Vec_Vec_i16(arr) => arr
            .get()
            .iter()
            .filter_map(|row| {
                if row.len() >= 3 {
                    Some(scale_and_orient(
                        row[0] as f64,
                        row[1] as f64,
                        row[2] as f64,
                    ))
                } else {
                    None
                }
            })
            .collect(),
        TagValue::Vec_Vec_i32(arr) => arr
            .get()
            .iter()
            .filter_map(|row| {
                if row.len() >= 3 {
                    Some(scale_and_orient(
                        row[0] as f64,
                        row[1] as f64,
                        row[2] as f64,
                    ))
                } else {
                    None
                }
            })
            .collect(),
        TagValue::Vec_f64(arr) => arr
            .get()
            .chunks_exact(3)
            .map(|row| scale_and_orient(row[0], row[1], row[2]))
            .collect(),
        TagValue::Vec_f32(arr) => arr
            .get()
            .chunks_exact(3)
            .map(|row| scale_and_orient(row[0] as f64, row[1] as f64, row[2] as f64))
            .collect(),
        TagValue::Vec_i16(arr) => arr
            .get()
            .chunks_exact(3)
            .map(|row| scale_and_orient(row[0] as f64, row[1] as f64, row[2] as f64))
            .collect(),
        TagValue::Vec_i32(arr) => arr
            .get()
            .chunks_exact(3)
            .map(|row| scale_and_orient(row[0] as f64, row[1] as f64, row[2] as f64))
            .collect(),
        _ => Vec::new(),
    }
}

pub fn extract_exposure(tags: &GroupedTagMap, out: &mut Vec<ExposureSample>, timestamp_scale: f64) {
    let exp_map = match tags.get(&GroupId::Exposure) {
        Some(m) => m,
        None => return,
    };

    if let Some(data) = exp_map.get(&TagId::Data) {
        if let TagValue::Vec_TimeScalar_f64(samples) = &data.value {
            out.extend(samples.get().iter().filter_map(|sample| {
                (sample.v > 0.0 && sample.v.is_finite()).then_some(ExposureSample {
                    timestamp_us: (sample.t * timestamp_scale).round() as i64,
                    iso: None,
                    shutter_speed: Some(sample.v),
                    white_balance: None,
                })
            }));
            return;
        }
    }

    let iso = exp_map.get(&TagId::ISOValue).and_then(|t| match &t.value {
        TagValue::u32(v) => Some(*v.get()),
        TagValue::u16(v) => Some(*v.get() as u32),
        _ => None,
    });

    let shutter_speed = exp_map
        .get(&TagId::ShutterSpeed)
        .and_then(|t| match &t.value {
            TagValue::f64(v) => Some(*v.get()),
            TagValue::f32(v) => Some(*v.get() as f64),
            _ => None,
        });

    let white_balance = exp_map
        .get(&TagId::WhiteBalance)
        .and_then(|t| match &t.value {
            TagValue::u32(v) => Some(*v.get()),
            TagValue::u16(v) => Some(*v.get() as u32),
            _ => None,
        });

    if iso.is_some() || shutter_speed.is_some() || white_balance.is_some() {
        out.push(ExposureSample {
            timestamp_us: 0,
            iso,
            shutter_speed,
            white_balance,
        });
    }
}

pub fn extract_quaternions(tags: &GroupedTagMap, out: &mut Vec<QuaternionSample>) {
    // 1. GroupId::Quaternion (fused / post-processed)
    if let Some(quat_map) = tags.get(&GroupId::Quaternion) {
        if let Some(data_tag) = quat_map.get(&TagId::Data) {
            if let TagValue::Vec_TimeQuaternion_f64(arr) = &data_tag.value {
                for tq in arr.get() {
                    let q = [tq.v.w, tq.v.x, tq.v.y, tq.v.z];
                    let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                    if norm.is_finite() && norm > 1e-12 {
                        out.push(QuaternionSample {
                            timestamp_us: (tq.t * 1000.0) as i64,
                            w: q[0],
                            x: q[1],
                            y: q[2],
                            z: q[3],
                        });
                    }
                }
                return;
            }
        }
    }

    // 2. GroupId::CameraOrientation (standard GPMF CORI)
    let cori_native = u32::from_be_bytes(*b"CORI");
    let cam_map = tags.get(&GroupId::CameraOrientation).or_else(|| {
        tags.values().find(|m| {
            m.get(&TagId::Data)
                .map(|t| t.description == "CORI" || t.native_id == Some(cori_native))
                .unwrap_or(false)
                || m.contains_key(&TagId::Unknown(cori_native))
        })
    });
    let cam_map = match cam_map {
        Some(m) => m,
        None => return,
    };
    let data_tag = match cam_map
        .get(&TagId::Data)
        .or_else(|| cam_map.get(&TagId::Unknown(cori_native)))
        .or_else(|| {
            cam_map
                .values()
                .find(|t| t.description == "CORI" || t.native_id == Some(cori_native))
        }) {
        Some(t) => t,
        None => return,
    };

    match &data_tag.value {
        TagValue::Vec_TimeQuaternion_f64(arr) => {
            for tq in arr.get() {
                let q = [tq.v.w, tq.v.x, tq.v.y, tq.v.z];
                let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                if norm.is_finite() && norm > 1e-12 {
                    out.push(QuaternionSample {
                        timestamp_us: (tq.t * 1000.0) as i64,
                        w: q[0],
                        x: q[1],
                        y: q[2],
                        z: q[3],
                    });
                }
            }
        }
        TagValue::Vec_Quaternioni16(arr) => {
            let scale = cam_map.get_t(TagId::Scale).copied().unwrap_or(32767i16) as f64;
            let s = if scale.abs() > 1e-12 { scale } else { 32767.0 };
            for q in arr.get() {
                let vals = [
                    q.w as f64 / s,
                    q.x as f64 / s,
                    q.y as f64 / s,
                    q.z as f64 / s,
                ];
                let norm = vals.iter().map(|v| v * v).sum::<f64>().sqrt();
                if norm.is_finite() && norm > 1e-12 {
                    out.push(QuaternionSample {
                        timestamp_us: 0,
                        w: vals[0],
                        x: vals[1],
                        y: vals[2],
                        z: vals[3],
                    });
                }
            }
        }
        TagValue::Vec_TimeVector3_f32(arr) => {
            for tv in arr.get() {
                let mut q = [tv.t as f64, tv.x as f64, tv.y as f64, tv.z as f64];
                let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                if norm.is_finite() && norm > 1e-12 {
                    q.iter_mut().for_each(|v| *v /= norm);
                    out.push(QuaternionSample {
                        timestamp_us: 0,
                        w: q[0],
                        x: q[1],
                        y: q[2],
                        z: q[3],
                    });
                }
            }
        }
        TagValue::Vec_TimeVector3_f64(arr) => {
            for tv in arr.get() {
                let mut q = [tv.t, tv.x, tv.y, tv.z];
                let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                if norm.is_finite() && norm > 1e-12 {
                    q.iter_mut().for_each(|v| *v /= norm);
                    out.push(QuaternionSample {
                        timestamp_us: 0,
                        w: q[0],
                        x: q[1],
                        y: q[2],
                        z: q[3],
                    });
                }
            }
        }
        TagValue::Vec_f32(arr) => {
            for chunk in arr.get().chunks_exact(4) {
                let mut q = [
                    chunk[0] as f64,
                    chunk[1] as f64,
                    chunk[2] as f64,
                    chunk[3] as f64,
                ];
                let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                if norm.is_finite() && norm > 1e-12 {
                    q.iter_mut().for_each(|v| *v /= norm);
                    out.push(QuaternionSample {
                        timestamp_us: 0,
                        w: q[0],
                        x: q[1],
                        y: q[2],
                        z: q[3],
                    });
                }
            }
        }
        TagValue::Vec_f64(arr) => {
            for chunk in arr.get().chunks_exact(4) {
                let mut q = [chunk[0], chunk[1], chunk[2], chunk[3]];
                let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                if norm.is_finite() && norm > 1e-12 {
                    q.iter_mut().for_each(|v| *v /= norm);
                    out.push(QuaternionSample {
                        timestamp_us: 0,
                        w: q[0],
                        x: q[1],
                        y: q[2],
                        z: q[3],
                    });
                }
            }
        }
        TagValue::Vec_Vec_f32(arr) => {
            for row in arr.get() {
                if row.len() >= 4 {
                    let mut q = [row[0] as f64, row[1] as f64, row[2] as f64, row[3] as f64];
                    let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                    if norm.is_finite() && norm > 1e-12 {
                        q.iter_mut().for_each(|v| *v /= norm);
                        out.push(QuaternionSample {
                            timestamp_us: 0,
                            w: q[0],
                            x: q[1],
                            y: q[2],
                            z: q[3],
                        });
                    }
                }
            }
        }
        TagValue::Vec_Vec_f64(arr) => {
            for row in arr.get() {
                if row.len() >= 4 {
                    let mut q = [row[0], row[1], row[2], row[3]];
                    let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                    if norm.is_finite() && norm > 1e-12 {
                        q.iter_mut().for_each(|v| *v /= norm);
                        out.push(QuaternionSample {
                            timestamp_us: 0,
                            w: q[0],
                            x: q[1],
                            y: q[2],
                            z: q[3],
                        });
                    }
                }
            }
        }
        _ => {
            let raw_bytes: &[u8] = match &data_tag.value {
                TagValue::Vec_TimeVector3_f32(v) => &v.raw_data,
                TagValue::Vec_TimeVector3_f64(v) => &v.raw_data,
                TagValue::Vec_Vec_f32(v) => &v.raw_data,
                TagValue::Vec_Vec_f64(v) => &v.raw_data,
                _ => &[],
            };
            let payload = if raw_bytes.len() >= 24 && (raw_bytes.len() - 8) % 16 == 0 {
                &raw_bytes[8..]
            } else if raw_bytes.len() >= 16 && raw_bytes.len() % 16 == 0 {
                raw_bytes
            } else if raw_bytes.len() >= 8 {
                &raw_bytes[8..]
            } else {
                &[]
            };
            for chunk in payload.chunks_exact(16) {
                let b0: [u8; 4] = match chunk[0..4].try_into() {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                let b1: [u8; 4] = match chunk[4..8].try_into() {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                let b2: [u8; 4] = match chunk[8..12].try_into() {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                let b3: [u8; 4] = match chunk[12..16].try_into() {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                let mut q = [
                    f32::from_be_bytes(b0) as f64,
                    f32::from_be_bytes(b1) as f64,
                    f32::from_be_bytes(b2) as f64,
                    f32::from_be_bytes(b3) as f64,
                ];
                let norm = q.iter().map(|v| v * v).sum::<f64>().sqrt();
                if norm.is_finite() && norm > 1e-12 {
                    q.iter_mut().for_each(|v| *v /= norm);
                    out.push(QuaternionSample {
                        timestamp_us: 0,
                        w: q[0],
                        x: q[1],
                        y: q[2],
                        z: q[3],
                    });
                }
            }
        }
    }
}

/// 从 telemetry tag map 提取镜头标定参数。
/// 优先从 `GroupId::Lens` / `TagId::Data` 的 JSON（DJI/GoPro 等嵌入的完整 lens profile）解析；
/// 兜底再尝试旧路径（`GroupId::Imager` 分散字段）。
pub fn extract_lens(tags: &GroupedTagMap) -> Option<LensProfile> {
    // 路径 1：从 Lens/Data JSON 解析（gyroflow 生成的完整 lens profile）
    if let Some(profile) = extract_lens_from_json(tags) {
        return Some(profile);
    }

    // 路径 2：从 Default/Metadata clip JSON 解析（DJI 嵌入的 digital_focal_length + distortion_coefficients）
    // DJI parser 把整个 clip_meta 序列化为 GroupId::Default / TagId::Metadata JSON，
    // 里面包含 digital_focal_length.focal_length 和 distortion_coefficients.coeffients。
    if let Some(profile) = extract_lens_from_clip_metadata(tags) {
        return Some(profile);
    }

    // 路径 3：旧路径——分散 tag 字段
    let distortion_coeffs: Vec<f64> = tags
        .get(&GroupId::Lens)
        .and_then(|m| m.get(&TagId::DistortionCoefficients))
        .and_then(|t| match &t.value {
            TagValue::Vec_f64(v) => Some(v.get().clone()),
            TagValue::Vec_f32(v) => Some(v.get().iter().map(|x| *x as f64).collect()),
            _ => None,
        })
        .unwrap_or_default();

    if distortion_coeffs.is_empty() {
        return None;
    }

    let get_f64 = |group: &GroupId, id: &TagId| -> Option<f64> {
        tags.get(group)?.get(id).and_then(|t| match &t.value {
            TagValue::f64(v) => Some(*v.get()),
            TagValue::f32(v) => Some(*v.get() as f64),
            _ => None,
        })
    };
    let get_u32 = |group: &GroupId, id: &TagId| -> Option<u32> {
        tags.get(group)?.get(id).and_then(|t| match &t.value {
            TagValue::u32(v) => Some(*v.get()),
            TagValue::u16(v) => Some(*v.get() as u32),
            _ => None,
        })
    };

    let fx = get_f64(&GroupId::Imager, &TagId::PixelFocalLength).unwrap_or(0.0);
    let cx = get_f64(&GroupId::Imager, &TagId::PrincipalPoint).unwrap_or(0.0);
    let w = get_u32(&GroupId::Imager, &TagId::SensorWidth).unwrap_or(0);
    let h = get_u32(&GroupId::Imager, &TagId::SensorHeight).unwrap_or(0);

    Some(LensProfile {
        camera_matrix: [fx, fx, cx, cx],
        distortion_coeffs,
        calib_width: w,
        calib_height: h,
    })
}

/// 从 DJI clip_meta JSON (`GroupId::Default` / `TagId::Metadata`) 提取 lens 信息。
/// JSON 结构（来自 dji/mod.rs handle_parsed! 里的 serde_json::to_value(&clip)）：
/// ```json
/// {
///   "digital_focal_length": { "focal_length": 1457.07 },
///   "distortion_coefficients": { "coeffients": [0.155, 0.137, -0.094, 0.004] }
/// }
/// ```
/// cx = video_width / 2, cy = video_height / 2（从 track header 获取不到，暂用 0 标记）
fn extract_lens_from_clip_metadata(tags: &GroupedTagMap) -> Option<LensProfile> {
    let meta_tag = tags.get(&GroupId::Default)?.get(&TagId::Metadata)?;
    let json = match &meta_tag.value {
        TagValue::Json(v) => v.get().clone(),
        _ => return None,
    };

    let focal_length = json
        .get("digital_focal_length")?
        .get("focal_length")?
        .as_f64()?;

    let coeffs_arr = json
        .get("distortion_coefficients")?
        .get("coeffients")? // 注意：DJI proto 拼写是 "coeffients" 不是 "coefficients"
        .as_array()?;
    let distortion_coeffs: Vec<f64> = coeffs_arr.iter().filter_map(|v| v.as_f64()).collect();
    if distortion_coeffs.len() < 4 {
        return None;
    }

    // DJI 的 camera_matrix 是 fx=fy=focal_length, cx=w/2, cy=h/2
    // 这里暂时 cx=cy=0，在 compute_transforms 时会通过 calib_width/height 重算
    // 实际上 DJI 的主点就是图像中心
    // 从 clip_streams_meta 获取不到分辨率，用 0 标记让外层从 video track 获取
    //
    // 更好的做法：直接用 track header 的分辨率，但这里拿不到
    // → 我们把 calib_width/height 设为 0，让 wasm-bridge fallback 用 videoWidth/videoHeight
    Some(LensProfile {
        camera_matrix: [focal_length, focal_length, 0.0, 0.0], // cx/cy=0 标记，需要外层补全
        distortion_coeffs,
        calib_width: 0,  // 标记：需外层用 videoWidth 补全
        calib_height: 0, // 标记：需外层用 videoHeight 补全
    })
}

/// 从 `GroupId::Lens` / `TagId::Data` 的 JSON 值解析 lens profile。
/// DJI telemetry-parser 在 `dji/mod.rs:get_lens_profile()` 生成此 JSON，格式：
/// ```json
/// { "fisheye_params": {
///     "camera_matrix": [[fx, 0, cx], [0, fy, cy], [0, 0, 1]],
///     "distortion_coeffs": [k1, k2, k3, k4]
///   },
///   "calib_dimension": { "w": 3840, "h": 2880 },
///   "frame_readout_time": 11.158  // ms, 可选
/// }
/// ```
fn extract_lens_from_json(tags: &GroupedTagMap) -> Option<LensProfile> {
    // Step 1: 检查 GroupId::Lens 是否存在
    let lens_group = match tags.get(&GroupId::Lens) {
        Some(g) => g,
        None => {
            // 列出所有可用的 GroupId 帮助调试
            let groups: Vec<String> = tags.keys().map(|k| format!("{:?}", k)).collect();
            crate::diag_warn(format!(
                "extract_lens: GroupId::Lens not found. Available groups: {:?}",
                groups
            ));
            return None;
        }
    };

    // Step 2: 检查 TagId::Data 是否存在
    let lens_tag = match lens_group.get(&TagId::Data) {
        Some(t) => t,
        None => {
            let tag_ids: Vec<String> = lens_group.keys().map(|k| format!("{:?}", k)).collect();
            crate::diag_warn(format!(
                "extract_lens: TagId::Data not found in Lens group. Available tags: {:?}",
                tag_ids
            ));
            return None;
        }
    };

    // Step 3: 检查是否是 Json 类型
    let json = match &lens_tag.value {
        TagValue::Json(v) => {
            let val = v.get().clone();
            crate::diag_info(format!(
                "extract_lens: Found JSON lens profile, keys: {:?}",
                val.as_object().map(|o| o.keys().collect::<Vec<_>>())
            ));
            val
        }
        _other => {
            crate::diag_warn(
                "extract_lens: TagValue is not Json, got variant index (check tags_impl.rs)",
            );
            crate::diag_warn(format!(
                "extract_lens: Tag description: {}",
                lens_tag.description
            ));
            return None;
        }
    };

    let fisheye = match json.get("fisheye_params") {
        Some(f) => f,
        None => {
            crate::diag_warn("extract_lens: 'fisheye_params' key not found in JSON");
            return None;
        }
    };

    let cm = fisheye.get("camera_matrix")?;
    let fx = cm.get(0)?.get(0)?.as_f64()?;
    let fy = cm.get(1)?.get(1)?.as_f64()?;
    let cx = cm.get(0)?.get(2)?.as_f64()?;
    let cy = cm.get(1)?.get(2)?.as_f64()?;

    let dc = fisheye.get("distortion_coeffs")?.as_array()?;
    let distortion_coeffs: Vec<f64> = dc.iter().filter_map(|v| v.as_f64()).collect();
    if distortion_coeffs.is_empty() {
        return None;
    }

    let calib = json.get("calib_dimension");
    let calib_width = calib
        .and_then(|c| c.get("w"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u32;
    let calib_height = calib
        .and_then(|c| c.get("h"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u32;

    crate::diag_info(format!(
        "extract_lens: SUCCESS: fx={:.2} fy={:.2} cx={:.2} cy={:.2} k={:?} calib={}x{}",
        fx, fy, cx, cy, &distortion_coeffs, calib_width, calib_height
    ));

    Some(LensProfile {
        camera_matrix: [fx, fy, cx, cy],
        distortion_coeffs,
        calib_width,
        calib_height,
    })
}

/// 从 `GroupId::Lens` / `TagId::Data` JSON 中读取 `frame_readout_time`（毫秒）。
pub fn extract_frame_readout_time_from_lens_json(tags: &GroupedTagMap) -> Option<f64> {
    let lens_tag = tags.get(&GroupId::Lens)?.get(&TagId::Data)?;
    let json = match &lens_tag.value {
        TagValue::Json(v) => v.get(),
        _ => return None,
    };
    json.get("frame_readout_time")?.as_f64()
}

/// Hamilton product of two quaternions in [w, x, y, z] layout.
fn quat_mul_wxyz(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    let [aw, ax, ay, az] = a;
    let [bw, bx, by, bz] = b;
    [
        aw * bw - ax * bx - ay * by - az * bz,
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
    ]
}

/// Build a rotation matrix R = Rz(roll) · Ry(pitch) · Rx(yaw) from euler angles in degrees.
/// Variable names follow telemetry-parser's `insert_lens_profile()`:
///   sr/cr = sin/cos(yaw), sp/cp = sin/cos(pitch), sy/cy = sin/cos(roll).
fn euler_to_rotation(yaw_deg: f64, pitch_deg: f64, roll_deg: f64) -> [[f64; 3]; 3] {
    let deg2rad = std::f64::consts::PI / 180.0;
    let (sr, cr) = (yaw_deg * deg2rad).sin_cos();
    let (sp, cp) = (pitch_deg * deg2rad).sin_cos();
    let (sy, cy) = (roll_deg * deg2rad).sin_cos();
    [
        [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
        [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
        [-sp, cp * sr, cp * cr],
    ]
}

/// Multiply two 3×3 matrices: C = A * B.
fn mat3_mul(a: &[[f64; 3]; 3], b: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let mut c = [[0.0f64; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            c[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
        }
    }
    c
}

/// Transpose a 3×3 matrix.
fn mat3_transpose(m: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    [
        [m[0][0], m[1][0], m[2][0]],
        [m[0][1], m[1][1], m[2][1]],
        [m[0][2], m[1][2], m[2][2]],
    ]
}

/// Convert a 3×3 rotation matrix to quaternion [w, x, y, z].
fn rotation_to_quaternion(m: &[[f64; 3]; 3]) -> [f64; 4] {
    let trace = m[0][0] + m[1][1] + m[2][2];
    if trace > 0.0 {
        let s = (trace + 1.0).sqrt() * 2.0; // s = 4*w
        [
            s / 4.0,
            (m[2][1] - m[1][2]) / s,
            (m[0][2] - m[2][0]) / s,
            (m[1][0] - m[0][1]) / s,
        ]
    } else if m[0][0] > m[1][1] && m[0][0] > m[2][2] {
        let s = (1.0 + m[0][0] - m[1][1] - m[2][2]).sqrt() * 2.0; // s = 4*x
        [
            (m[2][1] - m[1][2]) / s,
            s / 4.0,
            (m[0][1] + m[1][0]) / s,
            (m[0][2] + m[2][0]) / s,
        ]
    } else if m[1][1] > m[2][2] {
        let s = (1.0 + m[1][1] - m[0][0] - m[2][2]).sqrt() * 2.0; // s = 4*y
        [
            (m[0][2] - m[2][0]) / s,
            (m[0][1] + m[1][0]) / s,
            s / 4.0,
            (m[1][2] + m[2][1]) / s,
        ]
    } else {
        let s = (1.0 + m[2][2] - m[0][0] - m[1][1]).sqrt() * 2.0; // s = 4*z
        [
            (m[1][0] - m[0][1]) / s,
            (m[0][2] + m[2][0]) / s,
            (m[1][2] + m[2][1]) / s,
            s / 4.0,
        ]
    }
}

/// Compute the mounting misalignment quaternion from two sets of euler angles.
///
/// The shader applies: `rear_dir = rear_q ⊗ (R_flip · dir)`.
/// R_flip (180° Y-flip) handles the front-to-back reversal.
/// rear_q is ONLY the residual misalignment: `rear_q = R_rel = R1 · R0^T`.
/// When perfectly aligned, rear_q = identity [1, 0, 0, 0].
fn euler_pair_to_quaternion(
    yaw0: f64,
    pitch0: f64,
    roll0: f64,
    yaw1: f64,
    pitch1: f64,
    roll1: f64,
) -> [f64; 4] {
    let r0 = euler_to_rotation(yaw0, pitch0, roll0);
    let r1 = euler_to_rotation(yaw1, pitch1, roll1);
    let r0_t = mat3_transpose(&r0);
    let r_rel = mat3_mul(&r1, &r0_t);
    // R_rel is pure misalignment — no R_flip multiplication.
    rotation_to_quaternion(&r_rel)
}

/// Extract dual-lens calibration for panoramic cameras.
///
/// Dispatches by camera brand — each manufacturer stores calibration data
/// in a completely different format:
/// - **Insta360**: `offset_v3` float array in metadata JSON
/// - **DJI**: `pano_dewarp_params` protobuf object in metadata JSON
pub fn extract_dual_lens(tags: &GroupedTagMap, camera_brand: &str) -> Option<DualLensCalibration> {
    if camera_brand == "DJI"
        && let Some(TagDescription {
            value: TagValue::Json(stream),
            ..
        }) = tags
            .get(&GroupId::Custom("StreamMetadata".into()))
            .and_then(|group| group.get(&TagId::Data))
        && let Some(calibration) = extract_dual_lens_dji(stream.get())
    {
        return Some(calibration);
    }
    let meta_tag = tags.get(&GroupId::Default)?.get(&TagId::Metadata)?;
    let json = match &meta_tag.value {
        TagValue::Json(v) => v.get().clone(),
        _ => return None,
    };

    let result = match camera_brand {
        "Insta360" => {
            let offset_v3_len = json
                .get("offset_v3")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            crate::diag_info(format!(
                "extract_dual_lens [Insta360]: offset_v3.len={}",
                offset_v3_len
            ));
            extract_dual_lens_insv(&json)
        }
        "DJI" => {
            let has_pano = json.get("pano_dewarp_params").is_some();
            crate::diag_info(format!(
                "extract_dual_lens [DJI]: has_pano_dewarp_params={}",
                has_pano
            ));
            extract_dual_lens_dji(&json)
        }
        _ => {
            crate::diag_info(format!(
                "extract_dual_lens: unsupported brand '{}', skipping",
                camera_brand
            ));
            None
        }
    };

    if result.is_none() {
        crate::diag_warn(format!(
            "extract_dual_lens [{}]: no dual-lens calibration found",
            camera_brand
        ));
    }

    result
}

/// Parse Insta360 INSV dual-lens calibration from `offset_v3` array.
///
/// Verified layout (Insta360 X5, 40 values):
///   [0] = num (shared header: number of lenses, e.g. 2)
///   Per lens, 19 values each:
///     [+0]=xi  [+1]=fx  [+2]=fy  [+3]=cx  [+4]=cy
///     [+5]=yaw [+6]=pitch [+7]=roll  (extrinsic rotation, degrees)
///     [+8]=tx  [+9]=ty  [+10]=tz     (extrinsic translation)
///     [+11]=k1 [+12]=k2 [+13]=k3     (radial distortion)
///     [+14]=p1 [+15]=p2              (tangential distortion)
///     [+16]=width [+17]=height       (calibration resolution)
///     [+18]=lensType
///   Lens 0 starts at index 1, lens 1 starts at index 20.
///
/// Geometry: the full sensor is width×height (e.g. 10752×5376).
/// Two fisheyes sit side-by-side, each occupying a height×height square.
/// cx values are in FULL sensor coords — lens 1's cx must be remapped
/// by subtracting height to get per-fisheye local coordinates.
/// calib_width/calib_height are stored as the per-fisheye square dimension.
fn extract_dual_lens_insv(json: &serde_json::Value) -> Option<DualLensCalibration> {
    let offset_arr = json.get("offset_v3")?.as_array()?;
    let vals: Vec<f64> = offset_arr.iter().filter_map(|v| v.as_f64()).collect();

    // Need at least: 1 (num) + 19 (lens0) + 19 (lens1) = 39 values
    if vals.len() < 39 {
        return None;
    }

    // vals[0] = num (number of lenses); must be >= 2 for dual
    let num = vals[0] as u32;
    if num < 2 {
        return None;
    }

    // Full sensor dimensions from lens 0's fields
    let sensor_width = vals[1 + 16]; // e.g. 10752
    let sensor_height = vals[1 + 17]; // e.g. 5376
    // Each fisheye is a square with side = sensor_height
    let fisheye_size = sensor_height; // e.g. 5376

    // offset_v3 is calibrated in the raw 5376px lens plane, while decoded
    // tracks use window_crop_info.dst_* resized to dimension.*. Focal length
    // follows the cropped field; principal point remains in the raw lens plane,
    // matching telemetry-parser's native Insta360 lens-profile conversion.
    let output_width = json
        .pointer("/dimension/x")
        .and_then(|v| v.as_u64())
        .map(|v| v as f64)
        .unwrap_or(fisheye_size);
    let output_height = json
        .pointer("/dimension/y")
        .and_then(|v| v.as_u64())
        .map(|v| v as f64)
        .unwrap_or(fisheye_size);
    let crop_width = json
        .pointer("/window_crop_info/dst_width")
        .and_then(|v| v.as_u64())
        .map(|v| v as f64)
        .unwrap_or(fisheye_size);
    let crop_height = json
        .pointer("/window_crop_info/dst_height")
        .and_then(|v| v.as_u64())
        .map(|v| v as f64)
        .unwrap_or(fisheye_size);
    let focal_scale = (output_width / crop_width, output_height / crop_height);
    let center_scale = (output_width / fisheye_size, output_height / fisheye_size);

    let parse_lens = |base: usize, cx_offset: f64| -> PerLensCalibration {
        PerLensCalibration {
            xi: vals[base],
            alpha: None,
            fx: vals[base + 1] * focal_scale.0,
            fy: vals[base + 2] * focal_scale.1,
            // Remap cx to per-fisheye local coordinates
            cx: (vals[base + 3] - cx_offset) * center_scale.0,
            cy: vals[base + 4] * center_scale.1,
            radial_distortion: vec![vals[base + 11], vals[base + 12], vals[base + 13]],
            tangential_distortion: vec![vals[base + 14], vals[base + 15]],
            calib_width: output_width as u32,
            calib_height: output_height as u32,
        }
    };

    // Lens 0 (left half): cx is already in left-half coords, offset = 0
    let primary = parse_lens(1, 0.0);
    // Lens 1 (right half): cx is in full-sensor coords, subtract fisheye_size to get local
    let secondary = parse_lens(20, fisheye_size);

    crate::diag_info(format!(
        "extract_dual_lens_insv: sensor={}x{}, fisheye_sq={}, primary.cx={:.2}, secondary.cx={:.2} (raw {:.2} - {})",
        sensor_width,
        sensor_height,
        fisheye_size,
        primary.cx,
        secondary.cx,
        vals[20 + 3],
        fisheye_size,
    ));

    // Euler angles: yaw at +5, pitch at +6, roll at +7 relative to lens base
    let q = euler_pair_to_quaternion(
        vals[1 + 5],
        vals[1 + 6],
        vals[1 + 7],
        vals[20 + 5],
        vals[20 + 6],
        vals[20 + 7],
    );

    let primary_q = rotation_to_quaternion(&euler_to_rotation(vals[1 + 5], vals[1 + 6], 0.0));
    let secondary_q = rotation_to_quaternion(&euler_to_rotation(vals[20 + 5], vals[20 + 6], 0.0));
    Some(DualLensCalibration {
        insv_omni_v6: parse_insv_omni_v6(json, [crop_width, crop_height]),
        projection_model: LensProjectionModel::Mei,
        primary,
        secondary,
        secondary_to_primary_q: q,
        primary_world_to_camera_q: Some(primary_q),
        secondary_world_to_camera_q: Some(secondary_q),
        coordinate_fingerprint_static: None,
        primary_world_to_camera_t: None,
        secondary_world_to_camera_t: None,
        target_basis: None,
    })
}

fn parse_insv_omni_v6(
    json: &serde_json::Value,
    crop: [f64; 2],
) -> Option<[media_telemetry_types::InsvOmniLens; 2]> {
    let raw = json.get("offset_v6")?.as_array()?;
    if !(raw.len() == 55 || raw.len() == 56)
        || raw[0].as_f64()? != 2.0
        || !crop.iter().all(|n| n.is_finite() && *n > 1.)
    {
        return None;
    }
    let eye = |index: usize| {
        let start = 1 + index * 27;
        let values: Vec<_> = raw[start..start + 27]
            .iter()
            .map(serde_json::Value::as_f64)
            .collect::<Option<_>>()?;
        let side = values[25];
        // The optical-flow working profile and housing footprint have been
        // characterized for the X5 type-113 lens pair.
        if !values.iter().all(|x| x.is_finite())
            || values[26] != 113.
            || side <= 0.
            || values[24] != 2. * side
            || values[1] <= 0.
            || values[2] <= 0.
        {
            return None;
        }
        // offset_v6 intrinsics use the uncropped sensor. The working image
        // removes a symmetric border before resizing with aligned endpoints.
        let border = [(side - crop[0]) * 0.5, (side - crop[1]) * 0.5];
        Some(media_telemetry_types::InsvOmniLens {
            crop_size: Some(crop),
            focal: [values[1] / (crop[0] - 1.), values[2] / (crop[1] - 1.)],
            center: [
                (values[3] - side * index as f64 - border[0]) / (crop[0] - 1.),
                (values[4] - border[1]) / (crop[1] - 1.),
            ],
            angles_deg: values[5..8].try_into().ok()?,
            xi: values[0],
            distortion: values[11..24].try_into().ok()?,
        })
    };
    Some([eye(0)?, eye(1)?])
}

/// Parse DJI dual-lens calibration from `pano_dewarp_params` object.
///
/// Actual JSON structure (from serde serialization of protobuf structs):
/// ```json
/// {
///   "pano_dewarp_params": {
///     "native_refine_master": { "fx": 1.0, "fy": 1.0, "cx": 0.5, "cy": 0.5,
///                               "k1": 0.0, ..., "k9": 0.0, "xi": 0.0,
///                               "width": 3840.0, "height": 3840.0,
///                               "yaw": 0.0, "pitch": 0.0, "roll": 0.0,
///                               "cam_extri_q": { "quaternion_w": 1, "quaternion_x": 0, ... } },
///     "native_refine_slave":  { ... same shape ... }
///   }
/// }
/// ```
fn extract_dual_lens_dji(json: &serde_json::Value) -> Option<DualLensCalibration> {
    let pano = json.get("pano_dewarp_params")?;
    let master = pano.get("native_refine_master")?;
    let slave = pano.get("native_refine_slave")?;

    let parse_dji_lens = |obj: &serde_json::Value| -> Option<PerLensCalibration> {
        let fx = obj.get("fx")?.as_f64()?;
        let fy = obj.get("fy")?.as_f64()?;
        let cx = obj.get("cx")?.as_f64()?;
        let cy = obj.get("cy")?.as_f64()?;
        let xi = obj.get("xi").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let width = obj.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0) as u32;
        let height = obj.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0) as u32;
        let radial: Vec<f64> = ["k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9"]
            .iter()
            .map(|name| obj.get(*name).and_then(|v| v.as_f64()).unwrap_or(0.0))
            .collect();
        let tangential: Vec<f64> = obj
            .get("p")
            .or_else(|| obj.get("tangent_coeff"))
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|v| v.as_f64()).collect())
            .unwrap_or_default();

        Some(PerLensCalibration {
            fx,
            fy,
            cx,
            cy,
            xi,
            alpha: None,
            radial_distortion: radial,
            tangential_distortion: tangential,
            calib_width: width,
            calib_height: height,
        })
    };

    // OSV texture order is slave, then master. Keep calibration in that order.
    let primary = parse_dji_lens(slave)?;
    let secondary = parse_dji_lens(master)?;

    let extract_cam_extri_q = |obj: &serde_json::Value| -> Option<[f64; 4]> {
        let q = obj.get("cam_extri_q")?;
        let value = [
            q.get("quaternion_w")?.as_f64()?,
            q.get("quaternion_x")?.as_f64()?,
            q.get("quaternion_y")?.as_f64()?,
            q.get("quaternion_z")?.as_f64()?,
        ];
        (value != [0.0; 4]).then_some(value)
    };

    let master_q = extract_cam_extri_q(master);
    let slave_q = extract_cam_extri_q(slave);
    let q = match (master_q, slave_q) {
        (Some(master_q), Some(slave_q)) => {
            let full_relative = quat_mul_wxyz(
                master_q,
                [slave_q[0], -slave_q[1], -slave_q[2], -slave_q[3]],
            );
            let mut residual = quat_mul_wxyz([0.0, 0.0, -1.0, 0.0], full_relative);
            let norm = residual.iter().map(|v| v * v).sum::<f64>().sqrt();
            residual.iter_mut().for_each(|v| *v /= norm);
            if residual[0] < 0.0 {
                residual.iter_mut().for_each(|v| *v = -*v);
            }
            residual
        }
        _ => [1.0, 0.0, 0.0, 0.0],
    };

    Some(DualLensCalibration {
        insv_omni_v6: None,
        projection_model: LensProjectionModel::Equidistant,
        primary,
        secondary,
        secondary_to_primary_q: q,
        primary_world_to_camera_q: slave_q,
        secondary_world_to_camera_q: master_q,
        coordinate_fingerprint_static: None,
        primary_world_to_camera_t: None,
        secondary_world_to_camera_t: None,
        target_basis: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn fmt_f64(v: &f64) -> String {
        format!("{v}")
    }
    fn fmt_u32(v: &u32) -> String {
        format!("{v}")
    }
    fn fmt_vec_gps(v: &Vec<GpsData>) -> String {
        format!("{v:?}")
    }
    fn fmt_vec_tq(v: &Vec<TimeQuaternion<f64>>) -> String {
        format!("{v:?}")
    }
    fn fmt_vec_f64(v: &Vec<f64>) -> String {
        format!("{v:?}")
    }
    fn fmt_vec_ts(v: &Vec<TimeScalar<f64>>) -> String {
        format!("{v:?}")
    }

    fn make_tag(group: GroupId, id: TagId, value: TagValue) -> (GroupId, TagId, TagDescription) {
        (
            group.clone(),
            id.clone(),
            TagDescription {
                group,
                id,
                native_id: None,
                description: String::new(),
                value,
            },
        )
    }

    fn build_grouped_tag_map(tags: Vec<(GroupId, TagId, TagDescription)>) -> GroupedTagMap {
        let mut map: GroupedTagMap = BTreeMap::new();
        for (group, id, desc) in tags {
            map.entry(group).or_default().insert(id, desc);
        }
        map
    }

    // ── IMU mock: small-amplitude hand-held jitter ──────────────────────

    fn mock_jitter_imu(num_samples: usize, sample_rate_hz: f64) -> Vec<IMUData> {
        let dt_ms = 1000.0 / sample_rate_hz;
        (0..num_samples)
            .map(|i| {
                let t = i as f64 * dt_ms;
                // ~3Hz hand tremor, ±0.03 rad/s amplitude
                let phase = t * 0.001 * std::f64::consts::TAU * 3.0;
                let jitter = 0.03 * phase.sin();
                IMUData {
                    timestamp_ms: t,
                    gyro: Some([jitter, jitter * 0.7, jitter * 0.4]),
                    accl: Some([jitter * 0.5, jitter * 0.3, 9.81 + jitter * 0.1]),
                    magn: None,
                }
            })
            .collect()
    }

    #[test]
    fn test_convert_imu_jitter_sample_count() {
        let imu_data = mock_jitter_imu(200, 200.0);
        let mut out = Vec::new();
        convert_imu_samples(&imu_data, &mut out);
        assert_eq!(out.len(), 200);
    }

    #[test]
    fn test_convert_imu_jitter_timestamps_monotonic() {
        let imu_data = mock_jitter_imu(100, 200.0);
        let mut out = Vec::new();
        convert_imu_samples(&imu_data, &mut out);
        for w in out.windows(2) {
            assert!(
                w[1].timestamp_us > w[0].timestamp_us,
                "timestamps must be strictly monotonic: {} vs {}",
                w[0].timestamp_us,
                w[1].timestamp_us
            );
        }
    }

    #[test]
    fn test_convert_imu_jitter_gyro_range() {
        let imu_data = mock_jitter_imu(1000, 200.0);
        let mut out = Vec::new();
        convert_imu_samples(&imu_data, &mut out);
        for s in &out {
            for &v in &s.gyro {
                assert!(
                    v.abs() < 0.05,
                    "hand jitter gyro should be < 0.05 rad/s, got {v}"
                );
            }
        }
    }

    #[test]
    fn test_convert_imu_jitter_accel_gravity_dominant() {
        let imu_data = mock_jitter_imu(1000, 200.0);
        let mut out = Vec::new();
        convert_imu_samples(&imu_data, &mut out);
        for s in &out {
            let mag = (s.accel[0].powi(2) + s.accel[1].powi(2) + s.accel[2].powi(2)).sqrt();
            assert!(
                (mag - 9.81).abs() < 0.5,
                "accel magnitude should be ~9.81 m/s², got {mag}"
            );
        }
    }

    #[test]
    fn test_convert_imu_gyro_only() {
        let imu_data = vec![
            IMUData {
                timestamp_ms: 0.0,
                gyro: Some([0.1, 0.2, 0.3]),
                accl: None,
                magn: None,
            },
            IMUData {
                timestamp_ms: 5.0,
                gyro: Some([0.4, 0.5, 0.6]),
                accl: None,
                magn: None,
            },
        ];
        let mut out = Vec::new();
        convert_imu_samples(&imu_data, &mut out);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].accel, [0.0; 3]);
        assert_eq!(out[1].gyro, [0.4, 0.5, 0.6]);
    }

    #[test]
    fn test_convert_imu_accel_only() {
        let imu_data = vec![IMUData {
            timestamp_ms: 0.0,
            gyro: None,
            accl: Some([0.0, 0.0, 9.81]),
            magn: None,
        }];
        let mut out = Vec::new();
        convert_imu_samples(&imu_data, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].gyro, [0.0; 3]);
        assert_eq!(out[0].accel, [0.0, 0.0, 9.81]);
    }

    #[test]
    fn test_convert_imu_skips_empty() {
        let imu_data = vec![
            IMUData {
                timestamp_ms: 0.0,
                gyro: None,
                accl: None,
                magn: None,
            },
            IMUData {
                timestamp_ms: 5.0,
                gyro: Some([0.1, 0.0, 0.0]),
                accl: None,
                magn: None,
            },
        ];
        let mut out = Vec::new();
        convert_imu_samples(&imu_data, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].timestamp_us, 5000);
    }

    // ── GPS extraction ──────────────────────────────────────────────────

    #[test]
    fn test_extract_gps_basic() {
        let gps_points = vec![
            GpsData {
                is_acquired: true,
                unix_timestamp: 1700000000.0,
                lat: 31.2304,
                lon: 121.4737,
                speed: 18.0, // upstream GpsData is km/h; public output is m/s
                track: 0.0,
                altitude: 10.0,
                ..Default::default()
            },
            GpsData {
                is_acquired: false,
                unix_timestamp: 1700000001.0,
                lat: 0.0,
                lon: 0.0,
                speed: 0.0,
                track: 0.0,
                altitude: 0.0,
                ..Default::default()
            },
            GpsData {
                is_acquired: true,
                unix_timestamp: 1700000002.0,
                lat: 31.2305,
                lon: 121.4738,
                speed: 16.2, // public output must be 4.5 m/s
                track: 0.0,
                altitude: 11.0,
                ..Default::default()
            },
        ];

        let (g, id, desc) = make_tag(
            GroupId::GPS,
            TagId::Data,
            TagValue::Vec_GpsData(ValueType::new_parsed(fmt_vec_gps, gps_points, vec![])),
        );
        let tags = build_grouped_tag_map(vec![(g, id, desc)]);

        let mut out = Vec::new();
        extract_gps(&tags, &mut out);

        // NEW SEMANTICS: unacquired rows are kept so downstream marker
        // sync stays intact via progress-based indexing.
        assert_eq!(out.len(), 3, "extract_gps must keep every raw row");
        assert_eq!(out[0].lat, 31.2304);
        assert_eq!(out[0].lon, 121.4737);
        assert_eq!(out[0].alt, 10.0);
        assert_eq!(out[0].speed, Some(5.0));
        assert!(out[0].is_acquired);
        assert!(!out[1].is_acquired, "row 2 was unacquired in raw stream");
        assert_eq!(out[1].lat, 0.0);
        assert_eq!(out[2].lat, 31.2305);
        assert_eq!(out[2].speed, Some(4.5));
        assert!(out[2].is_acquired);
    }

    #[test]
    fn test_extract_gps_zero_speed_preserved() {
        let gps_points = vec![GpsData {
            is_acquired: true,
            unix_timestamp: 1700000000.0,
            lat: 40.0,
            lon: -74.0,
            speed: 0.0,
            track: 0.0,
            altitude: 5.0,
            ..Default::default()
        }];

        let (g, id, desc) = make_tag(
            GroupId::GPS,
            TagId::Data,
            TagValue::Vec_GpsData(ValueType::new_parsed(fmt_vec_gps, gps_points, vec![])),
        );
        let tags = build_grouped_tag_map(vec![(g, id, desc)]);

        let mut out = Vec::new();
        extract_gps(&tags, &mut out);
        assert_eq!(out[0].speed, Some(0.0));
    }
    #[test]
    fn test_extract_gps_empty_map() {
        let tags: GroupedTagMap = BTreeMap::new();
        let mut out = Vec::new();
        extract_gps(&tags, &mut out);
        assert!(out.is_empty());
    }

    #[test]
    fn test_compute_sampling_rate_hz_10hz_gps9() {
        // Simulated GPS9 stream: 100 ms between samples → 10 Hz.
        let pts: Vec<GpsPoint> = (0..5)
            .map(|i| GpsPoint {
                timestamp_us: 1_700_000_000_000_000 + i * 100_000,
                lat: 0.0,
                lon: 0.0,
                alt: 0.0,
                speed: None,
                dop: None,
                is_acquired: true,
            })
            .collect();
        let rate = compute_sampling_rate_hz(&pts).unwrap();
        assert!((rate - 10.0).abs() < 1e-6, "expected 10 Hz, got {}", rate);
    }

    #[test]
    fn test_compute_sampling_rate_hz_robust_to_outliers() {
        // Median-based rate must survive a huge first delta (typical
        // pre-lock initialization jump).
        let mut pts: Vec<GpsPoint> = (0..5)
            .map(|i| GpsPoint {
                timestamp_us: 1_700_000_000_000_000 + i * 100_000,
                lat: 0.0,
                lon: 0.0,
                alt: 0.0,
                speed: None,
                dop: None,
                is_acquired: true,
            })
            .collect();
        // Inject a "pre-lock" leading row whose delta to the next is 10 s.
        pts.insert(
            0,
            GpsPoint {
                timestamp_us: 1_700_000_000_000_000 - 10_000_000,
                lat: 0.0,
                lon: 0.0,
                alt: 0.0,
                speed: None,
                dop: None,
                is_acquired: false,
            },
        );
        let rate = compute_sampling_rate_hz(&pts).unwrap();
        assert!(
            (rate - 10.0).abs() < 1e-6,
            "median survives outlier, got {}",
            rate
        );
    }

    #[test]
    fn test_compute_sampling_rate_hz_fewer_than_two() {
        assert!(compute_sampling_rate_hz(&[]).is_none());
        assert!(
            compute_sampling_rate_hz(&[GpsPoint {
                timestamp_us: 0,
                lat: 0.0,
                lon: 0.0,
                alt: 0.0,
                speed: None,
                dop: None,
                is_acquired: true,
            }])
            .is_none()
        );
    }

    // ── Exposure extraction ─────────────────────────────────────────────

    #[test]
    fn test_extract_exposure_full() {
        let tags = build_grouped_tag_map(vec![
            make_tag(
                GroupId::Exposure,
                TagId::ISOValue,
                TagValue::u32(ValueType::new_parsed(fmt_u32, 800, vec![])),
            ),
            make_tag(
                GroupId::Exposure,
                TagId::ShutterSpeed,
                TagValue::f64(ValueType::new_parsed(fmt_f64, 0.004, vec![])),
            ),
            make_tag(
                GroupId::Exposure,
                TagId::WhiteBalance,
                TagValue::u32(ValueType::new_parsed(fmt_u32, 5500, vec![])),
            ),
        ]);

        let mut out = Vec::new();
        extract_exposure(&tags, &mut out, 1000.0);

        assert_eq!(out.len(), 1);
        assert_eq!(out[0].iso, Some(800));
        assert!((out[0].shutter_speed.unwrap() - 0.004).abs() < 1e-10);
        assert_eq!(out[0].white_balance, Some(5500));
    }

    #[test]
    fn test_extract_insta360_exposure_track() {
        let samples = vec![
            TimeScalar { t: 12.5, v: 0.004 },
            TimeScalar { t: 52.5, v: 0.008 },
        ];
        let tags = build_grouped_tag_map(vec![make_tag(
            GroupId::Exposure,
            TagId::Data,
            TagValue::Vec_TimeScalar_f64(ValueType::new_parsed(fmt_vec_ts, samples, vec![])),
        )]);

        let mut out = Vec::new();
        extract_exposure(&tags, &mut out, 1_000_000.0);

        assert_eq!(out.len(), 2);
        assert_eq!(out[0].timestamp_us, 12_500_000);
        assert_eq!(out[1].timestamp_us, 52_500_000);
        assert_eq!(out[1].shutter_speed, Some(0.008));
    }

    #[test]
    fn test_extract_exposure_partial() {
        let tags = build_grouped_tag_map(vec![make_tag(
            GroupId::Exposure,
            TagId::ISOValue,
            TagValue::u32(ValueType::new_parsed(fmt_u32, 400, vec![])),
        )]);

        let mut out = Vec::new();
        extract_exposure(&tags, &mut out, 1000.0);

        assert_eq!(out.len(), 1);
        assert_eq!(out[0].iso, Some(400));
        assert_eq!(out[0].shutter_speed, None);
        assert_eq!(out[0].white_balance, None);
    }

    #[test]
    fn test_extract_exposure_empty() {
        let tags: GroupedTagMap = BTreeMap::new();
        let mut out = Vec::new();
        extract_exposure(&tags, &mut out, 1000.0);
        assert!(out.is_empty());
    }

    // ── Quaternion extraction ───────────────────────────────────────────

    #[test]
    fn test_extract_quaternions_basic() {
        let quats = vec![
            TimeQuaternion {
                t: 0.0,
                v: Quaternion {
                    w: 1.0,
                    x: 0.0,
                    y: 0.0,
                    z: 0.0,
                },
            },
            TimeQuaternion {
                t: 5.0,
                v: Quaternion {
                    w: 0.9999,
                    x: 0.01,
                    y: 0.005,
                    z: -0.003,
                },
            },
        ];

        let (g, id, desc) = make_tag(
            GroupId::Quaternion,
            TagId::Data,
            TagValue::Vec_TimeQuaternion_f64(ValueType::new_parsed(fmt_vec_tq, quats, vec![])),
        );
        let tags = build_grouped_tag_map(vec![(g, id, desc)]);

        let mut out = Vec::new();
        extract_quaternions(&tags, &mut out);

        assert_eq!(out.len(), 2);
        assert_eq!(out[0].w, 1.0);
        assert_eq!(out[0].timestamp_us, 0);
        assert_eq!(out[1].x, 0.01);
        assert_eq!(out[1].timestamp_us, 5000); // t=5.0ms → 5000µs
    }

    #[test]
    fn test_extract_quaternions_empty_map() {
        let tags: GroupedTagMap = BTreeMap::new();
        let mut out = Vec::new();
        extract_quaternions(&tags, &mut out);
        assert!(out.is_empty());
    }

    // ── Lens extraction ──────────────────────────────────────────────

    #[test]
    fn test_extract_lens_basic() {
        let coeffs = vec![-0.1, 0.05, 0.0, -0.002];
        let tags = build_grouped_tag_map(vec![
            make_tag(
                GroupId::Lens,
                TagId::DistortionCoefficients,
                TagValue::Vec_f64(ValueType::new_parsed(fmt_vec_f64, coeffs.clone(), vec![])),
            ),
            make_tag(
                GroupId::Imager,
                TagId::PixelFocalLength,
                TagValue::f64(ValueType::new_parsed(fmt_f64, 920.5, vec![])),
            ),
            make_tag(
                GroupId::Imager,
                TagId::SensorWidth,
                TagValue::u32(ValueType::new_parsed(fmt_u32, 3840, vec![])),
            ),
            make_tag(
                GroupId::Imager,
                TagId::SensorHeight,
                TagValue::u32(ValueType::new_parsed(fmt_u32, 2160, vec![])),
            ),
        ]);

        let lens = extract_lens(&tags);
        assert!(lens.is_some());
        let lens = lens.unwrap();
        assert_eq!(lens.distortion_coeffs, coeffs);
        assert_eq!(lens.camera_matrix[0], 920.5);
        assert_eq!(lens.calib_width, 3840);
        assert_eq!(lens.calib_height, 2160);
    }

    #[test]
    fn test_extract_lens_no_distortion_returns_none() {
        let tags: GroupedTagMap = BTreeMap::new();
        assert!(extract_lens(&tags).is_none());
    }

    #[test]
    fn test_extract_lens_distortion_only() {
        let coeffs = vec![0.01, -0.005];
        let tags = build_grouped_tag_map(vec![make_tag(
            GroupId::Lens,
            TagId::DistortionCoefficients,
            TagValue::Vec_f64(ValueType::new_parsed(fmt_vec_f64, coeffs.clone(), vec![])),
        )]);

        let lens = extract_lens(&tags).unwrap();
        assert_eq!(lens.distortion_coeffs, coeffs);
        assert_eq!(lens.calib_width, 0);
        assert_eq!(lens.calib_height, 0);
    }

    // ── Extension fallback ──────────────────────────────────────────────

    struct MockExtension;
    impl crate::ExtensionParser for MockExtension {
        fn try_parse(
            &self,
            _data: &[u8],
            _filepath: &str,
        ) -> Result<MediaTelemetry, crate::ParseError> {
            Ok(MediaTelemetry {
                camera_brand: Some("MockBrand".into()),
                camera_model: Some("MockCam v1".into()),
                ..Default::default()
            })
        }
    }

    struct FailExtension;
    impl crate::ExtensionParser for FailExtension {
        fn try_parse(
            &self,
            _data: &[u8],
            _filepath: &str,
        ) -> Result<MediaTelemetry, crate::ParseError> {
            Err(crate::ParseError::UnsupportedFormat)
        }
    }

    #[test]
    fn test_extension_fallback_succeeds() {
        let ext: &dyn crate::ExtensionParser = &MockExtension;
        let result = crate::parse_file_with_extensions(b"not-a-real-video", &[ext]);
        assert!(result.is_ok());
        let t = result.unwrap();
        assert_eq!(t.camera_brand.as_deref(), Some("MockBrand"));
    }

    #[test]
    fn test_extension_chain_tries_all() {
        let fail: &dyn crate::ExtensionParser = &FailExtension;
        let mock: &dyn crate::ExtensionParser = &MockExtension;
        let result = crate::parse_file_with_extensions(b"not-a-real-video", &[fail, mock]);
        assert!(result.is_ok());
        assert_eq!(result.unwrap().camera_brand.as_deref(), Some("MockBrand"));
    }

    #[test]
    fn test_no_extension_unsupported() {
        let result = crate::parse_file(b"not-a-real-video");
        assert!(matches!(result, Err(crate::ParseError::UnsupportedFormat)));
    }

    #[test]
    fn test_extract_lens_from_dji_json() {
        // 模拟 DJI telemetry-parser 生成的 lens profile JSON（和 dji/mod.rs:get_lens_profile 一致）
        let profile = serde_json::json!({
            "calibrated_by": "DJI",
            "camera_brand": "DJI",
            "camera_model": "OsmoAction4",
            "calib_dimension": { "w": 3840, "h": 2880 },
            "orig_dimension": { "w": 3840, "h": 2880 },
            "output_dimension": { "w": 3840, "h": 2160 },
            "frame_readout_time": 11.158666522316894_f64,
            "official": true,
            "fisheye_params": {
                "camera_matrix": [
                    [1457.07373046875_f64, 0.0, 1920.0],
                    [0.0, 1457.07373046875_f64, 1440.0],
                    [0.0, 0.0, 1.0]
                ],
                "distortion_coeffs": [
                    0.15513110160827637_f64,
                    0.1371408998966217_f64,
                    -0.0938614010810852_f64,
                    0.0041704000905156136_f64
                ]
            }
        });

        // 构造 tag map
        let mut tags: GroupedTagMap = BTreeMap::new();
        let mut lens_map: TagMap = BTreeMap::new();

        fn fmt_json(v: &serde_json::Value) -> String {
            serde_json::to_string(v).unwrap()
        }

        let tag = TagDescription {
            group: GroupId::Lens,
            id: TagId::Data,
            description: "Lens profile".to_owned(),
            value: TagValue::Json(ValueType::new_parsed(fmt_json, profile.clone(), vec![])),
            native_id: None,
        };
        lens_map.insert(TagId::Data, tag);
        tags.insert(GroupId::Lens, lens_map);

        // 测试提取
        let result = extract_lens_from_json(&tags);
        assert!(
            result.is_some(),
            "extract_lens_from_json should return Some for DJI data"
        );

        let lens = result.unwrap();
        assert!(
            (lens.camera_matrix[0] - 1457.07).abs() < 0.1,
            "fx should be ~1457, got {}",
            lens.camera_matrix[0]
        );
        assert!(
            (lens.camera_matrix[1] - 1457.07).abs() < 0.1,
            "fy should be ~1457, got {}",
            lens.camera_matrix[1]
        );
        assert!(
            (lens.camera_matrix[2] - 1920.0).abs() < 0.1,
            "cx should be ~1920, got {}",
            lens.camera_matrix[2]
        );
        assert!(
            (lens.camera_matrix[3] - 1440.0).abs() < 0.1,
            "cy should be ~1440, got {}",
            lens.camera_matrix[3]
        );
        assert_eq!(lens.distortion_coeffs.len(), 4);
        assert!((lens.distortion_coeffs[0] - 0.1551).abs() < 0.001);
        assert_eq!(lens.calib_width, 3840);
        assert_eq!(lens.calib_height, 2880);

        // 测试 frame_readout_time 提取
        let frt = extract_frame_readout_time_from_lens_json(&tags);
        assert!(frt.is_some(), "frame_readout_time should be extractable");
        assert!((frt.unwrap() - 11.159).abs() < 0.01);
    }

    #[test]
    fn test_real_dji_action4_video_lens_extraction() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../.stage/gyro-fixtures/action4/DJI_20260107194958_0373_D.MP4");
        if !path.is_file() {
            eprintln!("Skipping: DJI test video not found at {}", path.display());
            return;
        }

        let data = std::fs::read(path).expect("Failed to read video");
        let result = crate::parse_file(&data);
        assert!(result.is_ok(), "parse_file failed: {:?}", result.err());
        let telemetry = result.unwrap();

        // 基本检查
        eprintln!("cameraModel: {:?}", telemetry.camera_model);
        eprintln!("quaternions: {}", telemetry.quaternions.len());
        eprintln!("imu_samples: {}", telemetry.imu_samples.len());
        eprintln!("frame_readout_time: {:?}", telemetry.frame_readout_time);

        eprintln!("lens_profile: {:?}", telemetry.lens_profile);
        assert!(
            telemetry.lens_profile.is_some(),
            "lens_profile should be extracted from DJI Action 4!"
        );

        let lens = telemetry.lens_profile.unwrap();
        eprintln!(
            "lens: fx={} fy={} cx={} cy={} k={:?} calib={}x{}",
            lens.camera_matrix[0],
            lens.camera_matrix[1],
            lens.camera_matrix[2],
            lens.camera_matrix[3],
            lens.distortion_coeffs,
            lens.calib_width,
            lens.calib_height
        );

        // 应该接近 DJI 嵌入的真实值
        assert!(
            (lens.camera_matrix[0] - 1457.07).abs() < 10.0,
            "fx should be ~1457, got {}",
            lens.camera_matrix[0]
        );
        assert!(
            lens.distortion_coeffs.len() >= 4,
            "should have >=4 distortion coeffs, got {}",
            lens.distortion_coeffs.len()
        );
    }
    #[test]
    fn routes_osmo_360_calibration_as_equidistant() {
        let master = serde_json::json!({
            "fx": 1062.0, "fy": 1061.0, "cx": 1914.0, "cy": 1906.0,
            "xi": 0.0, "width": 3840.0, "height": 3840.0,
            "k1": 0.06, "k2": -0.004, "k3": 0.002, "k4": -0.003,
            "k5": 0.0006, "tangent_coeff": [0.00001, -0.0003],
            "cam_extri_q": { "quaternion_w": 0.7079259157180786, "quaternion_x": 0.7061837315559387, "quaternion_y": 0.0007025755476206541, "quaternion_z": 0.012039911933243275 }
        });
        let slave = serde_json::json!({
            "fx": 1051.0, "fy": 1050.0, "cx": 1915.0, "cy": 1919.0,
            "xi": 0.0, "width": 3840.0, "height": 3840.0,
            "k1": 0.064, "k2": -0.011, "k3": 0.010, "k4": -0.007,
            "k5": 0.001, "tangent_coeff": [-0.00018, 0.0002],
            "cam_extri_q": { "quaternion_w": -0.0030558856669813395, "quaternion_x": 0.013964498415589333, "quaternion_y": 0.7073403000831604, "quaternion_z": -0.7067286372184753 }
        });
        let metadata = serde_json::json!({
            "pano_dewarp_params": { "native_refine_master": master, "native_refine_slave": slave }
        });

        let calibration = extract_dual_lens_dji(&metadata).expect("Osmo calibration");
        for group in [GroupId::Custom("StreamMetadata".into()), GroupId::Default] {
            let id = if group == GroupId::Default {
                TagId::Metadata
            } else {
                TagId::Data
            };
            let tags = build_grouped_tag_map(vec![make_tag(
                group.clone(),
                id.clone(),
                TagValue::Json(ValueType::new_parsed(
                    |v| format!("{v}"),
                    metadata.clone(),
                    vec![],
                )),
            )]);
            let projected = extract_dual_lens(&tags, "DJI").expect("DJI metadata projection");
            assert_eq!(
                serde_json::to_value(projected).unwrap(),
                serde_json::to_value(&calibration).unwrap()
            );
            assert!(extract_dual_lens(&tags, "Other").is_none());
            for absent in [
                serde_json::json!({}),
                serde_json::json!({"pano_dewarp_params": null}),
            ] {
                let tags = build_grouped_tag_map(vec![make_tag(
                    group.clone(),
                    id.clone(),
                    TagValue::Json(ValueType::new_parsed(|v| format!("{v}"), absent, vec![])),
                )]);
                assert!(extract_dual_lens(&tags, "DJI").is_none());
            }
        }
        assert_eq!(
            calibration.projection_model,
            LensProjectionModel::Equidistant
        );
        assert_eq!(calibration.primary.radial_distortion.len(), 9);
        assert_eq!(
            calibration.primary.radial_distortion,
            [0.064, -0.011, 0.010, -0.007, 0.001, 0.0, 0.0, 0.0, 0.0]
        );
        assert_eq!(
            calibration.primary.tangential_distortion,
            [-0.00018, 0.0002]
        );
        assert_eq!(
            (
                calibration.primary.fx,
                calibration.primary.fy,
                calibration.primary.cx,
                calibration.primary.cy,
                calibration.primary.calib_width,
                calibration.primary.calib_height,
            ),
            (1051.0, 1050.0, 1915.0, 1919.0, 3840, 3840)
        );
        assert!((calibration.secondary.fx - 1062.0).abs() < 1e-12);
        let expected = [
            0.9999950590153256,
            0.0007723235835324934,
            -0.0003138296080572534,
            0.003031001846711342,
        ];
        for (actual, expected) in calibration.secondary_to_primary_q.iter().zip(expected) {
            assert!((actual - expected).abs() < 1e-12, "{actual} != {expected}");
        }
        assert_eq!(
            calibration.primary_world_to_camera_q,
            Some([
                -0.0030558856669813395,
                0.013964498415589333,
                0.7073403000831604,
                -0.7067286372184753
            ])
        );
        assert_eq!(
            calibration.secondary_world_to_camera_q,
            Some([
                0.7079259157180786,
                0.7061837315559387,
                0.0007025755476206541,
                0.012039911933243275
            ])
        );
    }

    #[test]
    fn maps_insv_calibration_into_decoded_track_pixels() {
        let metadata = serde_json::json!({
            "dimension": { "x": 3840, "y": 3840 },
            "window_crop_info": { "src_width": 5376, "src_height": 5376, "dst_width": 5312, "dst_height": 5312 },
            "offset_v3": [
                2.0,
                2.0, 4269.53, 4269.67, 2688.39, 2703.29, 0.402, -0.432, 90.003, 0.0, 0.0, 0.0, 0.18702514, 2.0107255, -3.01867962, -0.00028597, -0.00027196, 10752.0, 5376.0, 113.0,
                2.0, 4276.26, 4277.82, 8078.34, 2692.77, -0.391, -0.355, 89.578, -0.002706, -0.000147, -0.032249, 0.19422133, 1.97706831, -2.96845055, 0.00193654, -0.00116275, 10752.0, 5376.0, 113.0
            ]
        });
        let calibration = extract_dual_lens_insv(&metadata).expect("INSV calibration");
        assert_eq!(
            (
                calibration.primary.calib_width,
                calibration.primary.calib_height
            ),
            (3840, 3840)
        );
        assert!((calibration.primary.fx - 4269.53 * 3840.0 / 5312.0).abs() < 1e-9);
        assert!((calibration.primary.cx - 2688.39 * 3840.0 / 5376.0).abs() < 1e-9);
        assert!((calibration.secondary.cx - (8078.34 - 5376.0) * 3840.0 / 5376.0).abs() < 1e-9);
        assert!(calibration.primary_world_to_camera_q.is_some());
        assert!(calibration.secondary_world_to_camera_q.is_some());
    }

    #[test]
    fn extracts_magnetometer_and_sensor_samples() {
        let mut group_map = TagMap::new();
        let mag_data = vec![
            TimeVector3 {
                t: 0.1,
                x: 10.0,
                y: -20.0,
                z: 30.0,
            },
            TimeVector3 {
                t: 0.2,
                x: 11.0,
                y: -21.0,
                z: 31.0,
            },
        ];
        group_map.insert(
            TagId::Data,
            TagDescription {
                group: GroupId::Magnetometer,
                id: TagId::Data,
                description: "Magnetometer data".to_string(),
                value: TagValue::Vec_TimeVector3_f64(ValueType::new_parsed(
                    |v| format!("{:?}", v),
                    mag_data,
                    Vec::new(),
                )),
                native_id: None,
            },
        );
        let mut grouped = GroupedTagMap::new();
        grouped.insert(GroupId::Magnetometer, group_map);

        let mut out = Vec::new();
        extract_magnetometer(&grouped, &mut out);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].timestamp_us, 100_000);
        assert_eq!(out[0].mag, [10.0, -20.0, 30.0]);
        assert_eq!(out[1].timestamp_us, 200_000);
        assert_eq!(out[1].mag, [11.0, -21.0, 31.0]);

        let vectors = extract_sensor_samples(&grouped, &GroupId::Magnetometer);
        assert_eq!(vectors.len(), 2);
        assert_eq!(vectors[0], [10.0, -20.0, 30.0]);
    }

    fn append_klv(
        buf: &mut Vec<u8>,
        key: &[u8; 4],
        type_char: u8,
        struct_size: u8,
        repeat: u16,
        data: &[u8],
    ) {
        buf.extend_from_slice(key);
        buf.push(type_char);
        buf.push(struct_size);
        buf.extend_from_slice(&repeat.to_be_bytes());
        buf.extend_from_slice(data);
        let pad = (4 - (data.len() % 4)) % 4;
        buf.extend(std::iter::repeat(0).take(pad));
    }

    #[test]
    fn test_parse_gpmf_strm_independent_scales_and_orientations() {
        let mut devc_payload = Vec::new();

        let mut strm1 = Vec::new();
        append_klv(&mut strm1, b"STNM", b'c', 1, 4, b"GYRO");
        append_klv(&mut strm1, b"SCAL", b's', 2, 1, &1000i16.to_be_bytes());
        append_klv(&mut strm1, b"SIUN", b'c', 1, 5, b"rad/s");
        append_klv(&mut strm1, b"ORIN", b'c', 1, 3, b"XYZ");
        append_klv(&mut strm1, b"ORIO", b'c', 1, 3, b"XYZ");
        let gyro_raw: [i16; 3] = [1000, 2000, 3000];
        let mut gyro_bytes = Vec::new();
        for v in gyro_raw {
            gyro_bytes.extend_from_slice(&v.to_be_bytes());
        }
        append_klv(&mut strm1, b"GYRO", b's', 2, 3, &gyro_bytes);

        let mut strm2 = Vec::new();
        append_klv(&mut strm2, b"STNM", b'c', 1, 4, b"ACCL");
        append_klv(&mut strm2, b"SCAL", b's', 2, 1, &500i16.to_be_bytes());
        append_klv(&mut strm2, b"SIUN", b'c', 1, 1, b"g");
        append_klv(&mut strm2, b"ORIN", b'c', 1, 3, b"yxz");
        append_klv(&mut strm2, b"ORIO", b'c', 1, 3, b"XYZ");
        let accl_raw: [i16; 3] = [500, 1000, 1500];
        let mut accl_bytes = Vec::new();
        for v in accl_raw {
            accl_bytes.extend_from_slice(&v.to_be_bytes());
        }
        append_klv(&mut strm2, b"ACCL", b's', 2, 3, &accl_bytes);

        let strm1_len = strm1.len();
        append_klv(
            &mut devc_payload,
            b"STRM",
            0,
            4,
            (strm1_len / 4) as u16,
            &strm1,
        );
        let strm2_len = strm2.len();
        append_klv(
            &mut devc_payload,
            b"STRM",
            0,
            4,
            (strm2_len / 4) as u16,
            &strm2,
        );

        let maps = parse_gpmf_strm_tag_maps(&devc_payload);
        assert_eq!(maps.len(), 2, "must decode 2 separate streams");

        let gyro_samples = extract_sensor_samples(&maps[0], &GroupId::Gyroscope);
        assert_eq!(gyro_samples.len(), 1);
        let deg_scale = 180.0 / std::f64::consts::PI;
        assert!((gyro_samples[0][0] - 1.0 * deg_scale).abs() < 1e-4);
        assert!((gyro_samples[0][1] - 2.0 * deg_scale).abs() < 1e-4);
        assert!((gyro_samples[0][2] - 3.0 * deg_scale).abs() < 1e-4);

        let accl_samples = extract_sensor_samples(&maps[1], &GroupId::Accelerometer);
        assert_eq!(accl_samples.len(), 1);
        let g_scale = 9.80665;
        assert!((accl_samples[0][0] - (-2.0 * g_scale)).abs() < 1e-4);
        assert!((accl_samples[0][1] - (-1.0 * g_scale)).abs() < 1e-4);
        assert!((accl_samples[0][2] - (-3.0 * g_scale)).abs() < 1e-4);
    }

    #[test]
    fn test_parse_gpmf_strm_cori_with_trailing_orio_preserves_basis() {
        let mut devc_payload = Vec::new();

        let quat_bytes = [
            0.5f32.to_be_bytes(),
            0.5f32.to_be_bytes(),
            0.5f32.to_be_bytes(),
            0.5f32.to_be_bytes(),
        ]
        .concat();

        let mut strm = Vec::new();
        // CORI followed by vector ORIO (xyZ: invert x and y, keep z for 3-vectors)
        append_klv(&mut strm, b"CORI", b'f', 16, 1, &quat_bytes);
        append_klv(&mut strm, b"ORIO", b'c', 1, 4, b"xyZ\0");

        let strm_len = strm.len();
        append_klv(
            &mut devc_payload,
            b"STRM",
            0,
            4,
            (strm_len / 4) as u16,
            &strm,
        );

        let maps = parse_gpmf_strm_tag_maps(&devc_payload);
        assert_eq!(maps.len(), 1, "must decode 1 stream");

        let mut quats = Vec::new();
        extract_quaternions(&maps[0], &mut quats);
        assert_eq!(quats.len(), 1);
        // Quaternion must retain its wxyz basis regardless of vector ORIO xyZ
        assert!((quats[0].w - 0.5).abs() < 1e-6);
        assert!((quats[0].x - 0.5).abs() < 1e-6);
        assert!((quats[0].y - 0.5).abs() < 1e-6);
        assert!((quats[0].z - 0.5).abs() < 1e-6);
    }

    #[test]
    fn test_extract_quaternions_filters_zero_cori_quaternion() {
        let mut devc_payload = Vec::new();

        let mut strm = Vec::new();
        append_klv(&mut strm, b"CORI", b'f', 16, 1, &[0u8; 16]);

        let strm_len = strm.len();
        append_klv(
            &mut devc_payload,
            b"STRM",
            0,
            4,
            (strm_len / 4) as u16,
            &strm,
        );

        let maps = parse_gpmf_strm_tag_maps(&devc_payload);
        assert_eq!(maps.len(), 1);

        let mut quats = Vec::new();
        extract_quaternions(&maps[0], &mut quats);
        assert!(quats.is_empty(), "all-zero quaternion must be filtered out");
    }

    #[test]
    fn test_parse_gpmf_strm_decodes_standard_magn_and_orientation() {
        let mut devc_payload = Vec::new();

        let mut strm = Vec::new();
        append_klv(&mut strm, b"ORIN", b'c', 1, 4, b"XYZ\0");
        let magn_raw = [
            15.0f32.to_be_bytes(),
            (-25.0f32).to_be_bytes(),
            35.0f32.to_be_bytes(),
        ]
        .concat();
        append_klv(&mut strm, b"MAGN", b'f', 12, 1, &magn_raw);

        let strm_len = strm.len();
        append_klv(
            &mut devc_payload,
            b"STRM",
            0,
            4,
            (strm_len / 4) as u16,
            &strm,
        );

        let maps = parse_gpmf_strm_tag_maps(&devc_payload);
        assert_eq!(maps.len(), 1);

        let samples = extract_sensor_samples(&maps[0], &GroupId::Magnetometer);
        assert_eq!(samples.len(), 1);
        assert!((samples[0][0] - 15.0).abs() < 1e-4);
        assert!((samples[0][1] - (-25.0)).abs() < 1e-4);
        assert!((samples[0][2] - 35.0).abs() < 1e-4);

        let mut mag_samples = Vec::new();
        extract_magnetometer(&maps[0], &mut mag_samples);
        assert_eq!(mag_samples.len(), 1);
        assert!((mag_samples[0].mag[0] - 15.0).abs() < 1e-4);
        assert!((mag_samples[0].mag[1] - (-25.0)).abs() < 1e-4);
        assert!((mag_samples[0].mag[2] - 35.0).abs() < 1e-4);
    }
    #[test]
    fn test_extract_gps_from_strm_raw_gps9_single_no_scal() {
        let mut strm = Vec::new();
        append_klv(&mut strm, b"STNM", b'c', 1, 3, b"GPS");
        append_klv(
            &mut strm,
            b"SIUN",
            b'c',
            1,
            25,
            b"deg,deg,m,m/s,m/s,-,s,-,-",
        );

        // Raw row from sample: 225217773, 1139582031, -3928, 4732, 4732, 0, 26093000, 0, 3
        let raw_vals: [i32; 9] = [225217773, 1139582031, -3928, 4732, 4732, 0, 26093000, 0, 3];
        let mut gps_bytes = Vec::new();
        for v in raw_vals {
            gps_bytes.extend_from_slice(&v.to_be_bytes());
        }
        append_klv(&mut strm, b"GPS9", b'l', 36, 1, &gps_bytes);

        let mut devc = Vec::new();
        let strm_len = strm.len();
        append_klv(&mut devc, b"STRM", 0, 4, (strm_len / 4) as u16, &strm);

        let pts = extract_gps_from_strm(&devc).expect("must decode valid GPS9 STRM");
        assert_eq!(pts.len(), 1, "must extract 1 GPS point");
        assert!(
            (pts[0].lat - 22.5217773).abs() < 1e-7,
            "lat mismatch: {}",
            pts[0].lat
        );
        assert!(
            (pts[0].lon - 113.9582031).abs() < 1e-7,
            "lon mismatch: {}",
            pts[0].lon
        );
        assert!(
            (pts[0].alt - (-3.928)).abs() < 1e-4,
            "negative alt mismatch: {}",
            pts[0].alt
        );
        assert_eq!(pts[0].speed, Some(4.732), "speed mismatch");
        assert_eq!(pts[0].dop, None, "DOP 0 should become None");
        assert!(pts[0].is_acquired, "fix=3 must be acquired");
        // UTC unix timestamp: 946684800 + 0*86400 + 26093 = 946710893 s -> 946710893000000 us
        assert_eq!(
            pts[0].timestamp_us, 946_710_893_000_000,
            "timestamp must be UTC unix not playback"
        );
    }

    #[test]
    fn test_extract_gps_from_strm_raw_gps9_multiple_with_scal_and_zero_speed_and_dop() {
        let mut strm = Vec::new();
        append_klv(&mut strm, b"STNM", b'c', 1, 4, b"GPS9");
        let scal_vals: [i32; 9] = [
            10_000_000, 10_000_000, 1_000, 1_000, 1_000, 1, 1_000, 100, 1,
        ];
        let mut scal_bytes = Vec::new();
        for v in scal_vals {
            scal_bytes.extend_from_slice(&v.to_be_bytes());
        }
        append_klv(&mut strm, b"SCAL", b'l', 4, 9, &scal_bytes);

        // Row 1: acquired fix=3, dop=150 (1.5), speed=4732 (4.732)
        // Row 2: unacquired fix=0, dop=120 (1.2), speed=0 (0.0 preserved)
        let row1: [i32; 9] = [
            225217773, 1139582031, -3928, 4732, 4732, 0, 26093000, 150, 3,
        ];
        let row2: [i32; 9] = [225217800, 1139583000, 1000, 0, 0, 0, 26094000, 120, 0];
        let mut gps_bytes = Vec::new();
        for v in row1 {
            gps_bytes.extend_from_slice(&v.to_be_bytes());
        }
        for v in row2 {
            gps_bytes.extend_from_slice(&v.to_be_bytes());
        }
        append_klv(&mut strm, b"GPS9", b'l', 36, 2, &gps_bytes);

        let mut devc = Vec::new();
        let strm_len = strm.len();
        append_klv(&mut devc, b"STRM", 0, 4, (strm_len / 4) as u16, &strm);

        let pts = extract_gps_from_strm(&devc).expect("must decode valid GPS9 STRM with SCAL");
        assert_eq!(pts.len(), 2, "must keep both rows including unacquired");

        // Row 1 checks
        assert!((pts[0].lat - 22.5217773).abs() < 1e-7);
        assert!((pts[0].lon - 113.9582031).abs() < 1e-7);
        assert!((pts[0].alt - (-3.928)).abs() < 1e-4);
        assert_eq!(pts[0].speed, Some(4.732));
        assert_eq!(pts[0].dop, Some(1.5));
        assert!(pts[0].is_acquired);
        assert_eq!(pts[0].timestamp_us, 946_710_893_000_000);

        // Row 2 checks: zero speed preserved, fix=0 unacquired retained
        assert_eq!(
            pts[1].speed,
            Some(0.0),
            "zero speed must be preserved as Some(0.0)"
        );
        assert_eq!(pts[1].dop, Some(1.2));
        assert!(!pts[1].is_acquired, "fix=0 must remain unacquired");
        assert_eq!(pts[1].timestamp_us, 946_710_894_000_000);
    }

    #[test]
    fn test_extract_gps_from_strm_truncated_2nd_strm() {
        let mut strm1 = Vec::new();
        append_klv(&mut strm1, b"STNM", b'c', 1, 3, b"GPS");
        let raw_vals: [i32; 9] = [225217773, 1139582031, -3928, 4732, 4732, 0, 26093000, 0, 3];
        let mut gps_bytes = Vec::new();
        for v in raw_vals {
            gps_bytes.extend_from_slice(&v.to_be_bytes());
        }
        append_klv(&mut strm1, b"GPS9", b'l', 36, 1, &gps_bytes);

        let mut devc = Vec::new();
        let strm1_len = strm1.len();
        append_klv(&mut devc, b"STRM", 0, 4, (strm1_len / 4) as u16, &strm1);

        // Append truncated 2nd STRM (header claims 64 bytes but only 8 bytes payload supplied)
        devc.extend_from_slice(b"STRM\x00\x04\x00\x10");
        devc.extend_from_slice(b"TRUNCATE");

        let res = extract_gps_from_strm(&devc);
        assert!(res.is_err(), "truncated 2nd STRM must return an error");
    }

    #[test]
    fn test_extract_gps_from_strm_l37repeat2() {
        let mut strm = Vec::new();
        append_klv(&mut strm, b"STNM", b'c', 1, 4, b"GPS9");
        let bad_bytes = vec![0u8; 74]; // 37 * 2 bytes
        append_klv(&mut strm, b"GPS9", b'l', 37, 2, &bad_bytes);

        let mut devc = Vec::new();
        let strm_len = strm.len();
        append_klv(&mut devc, b"STRM", 0, 4, (strm_len / 4) as u16, &strm);

        let res = extract_gps_from_strm(&devc);
        assert!(res.is_err(), "l37repeat2 must be rejected with an error");
    }

    #[test]
    fn test_extract_gps_from_strm_scal_scalar0() {
        let mut strm = Vec::new();
        append_klv(&mut strm, b"STNM", b'c', 1, 4, b"GPS9");
        // SCAL with scalar 0
        append_klv(&mut strm, b"SCAL", b'l', 4, 1, &0i32.to_be_bytes());
        let raw_vals: [i32; 9] = [225217773, 1139582031, -3928, 4732, 4732, 0, 26093000, 0, 3];
        let mut gps_bytes = Vec::new();
        for v in raw_vals {
            gps_bytes.extend_from_slice(&v.to_be_bytes());
        }
        append_klv(&mut strm, b"GPS9", b'l', 36, 1, &gps_bytes);

        let mut devc = Vec::new();
        let strm_len = strm.len();
        append_klv(&mut devc, b"STRM", 0, 4, (strm_len / 4) as u16, &strm);

        let res = extract_gps_from_strm(&devc);
        assert!(res.is_err(), "SCAL scalar 0 must return an error");
    }

    #[test]
    fn test_extract_gps_from_strm_wrongcount() {
        let mut strm = Vec::new();
        append_klv(&mut strm, b"STNM", b'c', 1, 4, b"GPS9");
        // Repeat count = 0
        append_klv(&mut strm, b"GPS9", b'l', 36, 0, &[]);

        let mut devc = Vec::new();
        let strm_len = strm.len();
        append_klv(&mut devc, b"STRM", 0, 4, (strm_len / 4) as u16, &strm);

        let res = extract_gps_from_strm(&devc);
        assert!(
            res.is_err(),
            "GPS9 with repeat count 0 must return an error"
        );
    }
    #[test]
    fn test_extract_gps_from_strm_scal_scalar_positive_rejected() {
        let mut strm = Vec::new();
        append_klv(&mut strm, b"STNM", b'c', 1, 4, b"GPS9");
        // SCAL with positive scalar (repeat=1, value 1000)
        append_klv(&mut strm, b"SCAL", b'l', 4, 1, &1000i32.to_be_bytes());
        let raw_vals: [i32; 9] = [225217773, 1139582031, -3928, 4732, 4732, 0, 26093000, 0, 3];
        let mut gps_bytes = Vec::new();
        for v in raw_vals {
            gps_bytes.extend_from_slice(&v.to_be_bytes());
        }
        append_klv(&mut strm, b"GPS9", b'l', 36, 1, &gps_bytes);

        let mut devc = Vec::new();
        let strm_len = strm.len();
        append_klv(&mut devc, b"STRM", 0, 4, (strm_len / 4) as u16, &strm);

        let res = extract_gps_from_strm(&devc);
        assert!(
            res.is_err(),
            "positive scalar SCAL must be rejected for GPS9 (requires 9 column scales)"
        );
    }
    #[test]
    fn insv_v6_normalizes_each_type_113_lens_in_record_order() {
        let mut values = vec![0.0; 55];
        values[0] = 2.;
        for (i, eye) in values[1..].chunks_exact_mut(27).enumerate() {
            eye[0..8].copy_from_slice(&[
                2.,
                4000.,
                4100.,
                2500. + 5000. * i as f64,
                2400.,
                0.25,
                -0.5,
                90.,
            ]);
            eye[11] = 0.1 + i as f64;
            eye[23] = -0.2;
            eye[24..27].copy_from_slice(&[10000., 5000., 113.]);
        }
        let parse =
            |v: &[f64]| parse_insv_omni_v6(&serde_json::json!({"offset_v6":v}), [5000., 5000.]);
        let eyes = parse(&values).unwrap();
        for (i, lens) in eyes.iter().enumerate() {
            assert_eq!(lens.center, [2500. / 4999., 2400. / 4999.]);
            assert_eq!(lens.focal, [4000. / 4999., 4100. / 4999.]);
            assert_eq!(lens.angles_deg, [0.25, -0.5, 90.]);
            assert_eq!(lens.distortion[0], 0.1 + i as f64);
            assert_eq!(lens.distortion[12], -0.2);
        }
        let cropped =
            parse_insv_omni_v6(&serde_json::json!({"offset_v6":values}), [4900., 4800.]).unwrap();
        for lens in cropped {
            assert_eq!(lens.crop_size, Some([4900., 4800.]));
            assert_eq!(lens.center, [2450. / 4899., 2300. / 4799.]);
            assert_eq!(lens.focal, [4000. / 4899., 4100. / 4799.]);
        }
        assert!(parse(&values[..54]).is_none());
        values[54] = 112.;
        assert!(parse(&values).is_none());
    }

    #[test]
    fn test_media_telemetry_gps_time_base_serde() {
        let mut telem = MediaTelemetry::default();
        assert!(telem.gps_time_base.is_none());

        let json = serde_json::to_string(&telem).unwrap();
        assert!(
            !json.contains("gpsTimeBase"),
            "None must be omitted from JSON"
        );

        telem.gps_time_base = Some(GpsTimeBase::SourceVideo);
        let json_sv = serde_json::to_string(&telem).unwrap();
        assert!(json_sv.contains(r#""gpsTimeBase":"source-video""#));

        let de_sv: GpsTimeBase = serde_json::from_str(r#""source-video""#).unwrap();
        assert_eq!(de_sv, GpsTimeBase::SourceVideo);

        telem.gps_time_base = Some(GpsTimeBase::Unix);
        let json_u = serde_json::to_string(&telem).unwrap();
        assert!(json_u.contains(r#""gpsTimeBase":"unix""#));

        let de_u: GpsTimeBase = serde_json::from_str(r#""unix""#).unwrap();
        assert_eq!(de_u, GpsTimeBase::Unix);
    }
}
