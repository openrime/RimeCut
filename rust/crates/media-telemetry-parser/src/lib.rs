use media_telemetry_types::MediaTelemetry;

pub use convert::{
    compute_sampling_rate_hz, extract_dual_lens, extract_exposure, extract_frame_exposure,
    extract_gps, extract_gps_from_strm, extract_in_camera_stabilizer, extract_lens,
    extract_magnetometer, extract_quaternions, extract_sensor_samples,
    extract_standard_telemetry_from_tag_map, extract_telemetry_metadata_from_tag_map,
    parse_gpmf_strm_tag_maps, to_media_telemetry as convert_gpmf_input_to_telemetry,
};
pub use extension::{ExtensionParser, ReadSeek};
pub use telemetry_parser;

mod convert;
mod gopro_gps;
#[cfg(test)]
mod gopro_gps_tests;
pub mod metadata;
mod spherical_video;
pub use metadata::{
    GpsMetadata, GyroMetadata, build_gps_metadata, build_gyro_metadata, gyro_sync_defaults,
};
pub use spherical_video::is_equirectangular_mp4_movie;
mod extension;
#[cfg(not(target_arch = "wasm32"))]
mod native_extension;
#[cfg(not(target_arch = "wasm32"))]
pub use native_extension::NativeTelemetryExtension;
// Diagnostic sink. The `diag_info`/`diag_warn`/`diag_error` call sites are
// wired throughout the parser to trace telemetry extraction. When live
// they're informative; in day-to-day work they flood the DevTools console
// on every video load. Keep the sinks stubbed here — flip either arm back
// on locally when diagnosing a specific extraction failure.
fn diag_console(_level: &str, _message: impl AsRef<str>) {}

pub(crate) fn diag_info(message: impl AsRef<str>) {
    diag_console("info", message);
}

pub(crate) fn diag_warn(message: impl AsRef<str>) {
    diag_console("warn", message);
}

pub(crate) fn diag_error(message: impl AsRef<str>) {
    diag_console("error", message);
}

#[derive(Debug)]
pub enum ParseError {
    UnsupportedFormat,
    MalformedData(String),
    Io(std::io::Error),
}

impl From<std::io::Error> for ParseError {
    fn from(e: std::io::Error) -> Self {
        ParseError::Io(e)
    }
}

pub fn parse_file(data: &[u8]) -> Result<MediaTelemetry, ParseError> {
    parse_file_with_extensions(data, &[])
}

/// Decode raw GPMF data into telemetry-parser's `Input` structure using the upstream GoPro GPMF decoder.
pub fn decode_raw_gpmf_input<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
    file_size: usize,
) -> Result<telemetry_parser::Input, ParseError> {
    telemetry_parser::Input::from_stream_with_options(
        reader,
        file_size as u64,
        "stream.gpmf",
        |_| {},
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        telemetry_parser::InputOptions::default(),
    )
    .map_err(|_| ParseError::UnsupportedFormat)
}

/// Parse raw GPMF data directly into `MediaTelemetry`.
pub fn parse_raw_gpmf(data: &[u8]) -> Result<MediaTelemetry, ParseError> {
    let mut cursor = std::io::Cursor::new(data);
    parse_raw_gpmf_from_reader(&mut cursor, data.len())
}

/// Parse raw GPMF from any seekable reader into `MediaTelemetry`.
pub fn parse_raw_gpmf_from_reader<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
    file_size: usize,
) -> Result<MediaTelemetry, ParseError> {
    let input = decode_raw_gpmf_input(reader, file_size)?;
    convert::to_media_telemetry(&input)
}

/// Parse telemetry from any seekable reader. Unlike `parse_file` (which
/// requires the entire file in memory as `&[u8]`), this accepts a streaming
/// `Read + Seek` — the parser only reads the bytes it needs (moov atom,
/// metadata tracks, etc.), making it suitable for multi-GB video files.
///
/// When `from_stream` fails and extension parsers are provided, falls back
/// to reading the full file into memory and trying each extension. This
/// fallback is capped at 2 GiB to avoid OOM in wasm32.
pub fn parse_from_reader<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
    file_size: usize,
    extensions: &[&dyn ExtensionParser],
) -> Result<MediaTelemetry, ParseError> {
    diag_info(format!("parse_from_reader: {} bytes", file_size));

    // Streaming extensions run first at every file size. Signature-gated
    // extensions avoid telemetry_parser falsely claiming custom gpmd tracks.
    for ext in extensions {
        reader.seek(std::io::SeekFrom::Start(0))?;
        match ext.try_parse_reader(reader, file_size as u64, "") {
            Ok(telemetry) => {
                diag_info("parse_from_reader: streaming extension parser succeeded");
                return Ok(telemetry);
            }
            Err(ParseError::UnsupportedFormat) => {}
            Err(err) => return Err(err),
        }
    }

    // Legacy slice-only extension fallback. Capped to stay within wasm32 limits.
    const MAX_FALLBACK: usize = 2 * 1024 * 1024 * 1024;
    if !extensions.is_empty() && file_size <= MAX_FALLBACK {
        diag_info(format!(
            "parse_from_reader: trying {} extension(s) first",
            extensions.len()
        ));
        if let Ok(data) = read_full(reader, file_size) {
            for ext in extensions {
                match ext.try_parse(&data, "") {
                    Ok(telemetry) => {
                        diag_info("parse_from_reader: extension parser succeeded");
                        return Ok(telemetry);
                    }
                    Err(ParseError::UnsupportedFormat) => {}
                    Err(err) => return Err(err),
                }
            }
            // Fall through to telemetry_parser using the already-buffered data
            // to avoid a second full-file read.
            let mut cursor = std::io::Cursor::new(&data[..]);
            return parse_with_telemetry_parser(&mut cursor, data.len());
        }
    }

    // No extension claimed the file; use telemetry_parser's streaming path.
    reader.seek(std::io::SeekFrom::Start(0))?;
    parse_with_telemetry_parser(reader, file_size)
}

fn has_supported_payload(telemetry: &MediaTelemetry) -> bool {
    // camera_brand comes from the detector, not necessarily decoded media.
    // All other fields represent supported source metadata or sample data.
    telemetry.camera_model.is_some()
        || !telemetry.imu_samples.is_empty()
        || !telemetry.quaternions.is_empty()
        || !telemetry.stabilization_targets.is_empty()
        || !telemetry.current_orientations.is_empty()
        || !telemetry.frame_exposure.is_empty()
        || !telemetry.magnetometer.is_empty()
        || !telemetry.gps_track.is_empty()
        || telemetry.gps_sampling_rate_hz.is_some()
        || telemetry.gps_time_base.is_some()
        || telemetry.lens_profile.is_some()
        || telemetry.frame_readout_time.is_some()
        || telemetry.imu_orientation.is_some()
        || !telemetry.exposure_track.is_empty()
        || telemetry.in_camera_stabilizer.is_some()
        || telemetry.dual_lens_calibration.is_some()
}

fn parse_with_telemetry_parser<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
    file_size: usize,
) -> Result<MediaTelemetry, ParseError> {
    match telemetry_parser::Input::from_stream(
        reader,
        file_size as u64,
        "",
        |_| {},
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
    ) {
        Ok(input) => {
            // Upstream can detect generic GPMF markers and decode only custom
            // tags. Unknown tags alone must not claim a supported format.
            let telemetry = convert::to_media_telemetry(&input)?;
            if !has_supported_payload(&telemetry) {
                return Err(ParseError::UnsupportedFormat);
            }
            diag_info(format!(
                "parse_with_telemetry_parser: ok (camera_type={:?}, camera_model={:?}, samples={})",
                input.camera_type(),
                input.camera_model(),
                input.samples.as_ref().map(|s| s.len()).unwrap_or(0)
            ));
            Ok(telemetry)
        }
        Err(err) => {
            diag_warn(format!(
                "parse_with_telemetry_parser: from_stream failed: {:?}",
                err
            ));
            Err(ParseError::UnsupportedFormat)
        }
    }
}

/// Read the entire file from a seekable reader into a Vec.
fn read_full<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
    file_size: usize,
) -> Result<Vec<u8>, ParseError> {
    reader.seek(std::io::SeekFrom::Start(0))?;
    let mut buf = vec![0u8; file_size];
    reader.read_exact(&mut buf)?;
    Ok(buf)
}

pub fn parse_file_with_extensions(
    data: &[u8],
    extensions: &[&dyn ExtensionParser],
) -> Result<MediaTelemetry, ParseError> {
    diag_info(format!(
        "parse_file_with_extensions: {} bytes, {} extensions",
        data.len(),
        extensions.len()
    ));

    // Extensions first — see parse_from_reader() for the rationale.
    for ext in extensions {
        match ext.try_parse(data, "") {
            Ok(telemetry) => {
                diag_info("parse_file_with_extensions: extension parser succeeded");
                return Ok(telemetry);
            }
            Err(ParseError::UnsupportedFormat) => {}
            Err(err) => return Err(err),
        }
    }

    let mut cursor = std::io::Cursor::new(data);
    parse_with_telemetry_parser(&mut cursor, data.len())
}

pub fn probe(header: &[u8]) -> bool {
    let mut cursor = std::io::Cursor::new(header);
    telemetry_parser::Input::from_stream(
        &mut cursor,
        header.len() as u64,
        "",
        |_| {},
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
    )
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_only_container_is_not_standard_telemetry() {
        // A custom MP4 can carry the same generic handler marker as GoPro
        // without containing any standard GPMF samples.
        let data = b"\0\0\0\x14ftypcust\0\0\0\0isom\0\0\0\x11freeGoPro MET";
        let mut reader = std::io::Cursor::new(data);
        let input = telemetry_parser::Input::from_stream(
            &mut reader,
            data.len() as u64,
            "",
            |_| {},
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        )
        .expect("upstream detects the generic handler marker");
        assert_eq!(input.camera_type(), "GoPro");
        assert!(matches!(
            parse_file(data),
            Err(ParseError::UnsupportedFormat)
        ));
        assert!(matches!(
            parse_from_reader(&mut reader, data.len(), &[]),
            Err(ParseError::UnsupportedFormat)
        ));
    }

    #[test]
    fn custom_gpmf_metadata_is_not_a_standard_parser_claim() {
        // Like real custom GPMF containers: device identity plus nested STRM
        // records with names, TYPE definitions and unknown custom payloads.
        let data = b"DEVC\0\x04\0\x14DVIDL\x04\0\x01\0\0\0\x01DVNMc\x08\0\x01Custom vCstm\0\x04\0\x0bSTRM\0\x04\0\x09STNMc\x04\0\x01InfoTYPEc\x01\0\x01L\0\0\0Info?\x04\0\x01\0\0\0\x01";
        let mut reader = std::io::Cursor::new(data);
        let input = decode_raw_gpmf_input(&mut reader, data.len()).unwrap();
        assert_eq!(input.camera_type(), "GoPro");
        assert!(
            input
                .samples
                .iter()
                .flatten()
                .filter_map(|sample| sample.tag_map.as_ref())
                .any(|groups| groups.values().any(|tags| !tags.is_empty())),
            "unknown metadata is decoded, but must not establish a supported claim"
        );
        let converted = convert::to_media_telemetry(&input).unwrap();
        assert_eq!(converted.camera_brand.as_deref(), Some("GoPro"));
        assert!(!has_supported_payload(&converted));
        assert!(matches!(
            parse_file(data),
            Err(ParseError::UnsupportedFormat)
        ));
        assert!(matches!(
            parse_from_reader(&mut reader, data.len(), &[]),
            Err(ParseError::UnsupportedFormat)
        ));
    }

    #[test]
    fn standard_camera_metadata_does_not_require_sensor_samples() {
        let data = b"DEVC\0\x04\0\x05MINFc\x0c\0\x01HERO9 Black\0";
        let telemetry = parse_file(data).expect("source camera metadata is a supported payload");
        assert_eq!(telemetry.camera_model.as_deref(), Some("HERO9 Black"));
        assert!(telemetry.imu_samples.is_empty());
        assert!(telemetry.gps_track.is_empty());
    }

    struct DecliningExtension;

    impl ExtensionParser for DecliningExtension {
        fn try_parse(&self, _data: &[u8], _filepath: &str) -> Result<MediaTelemetry, ParseError> {
            Err(ParseError::UnsupportedFormat)
        }
    }

    #[test]
    fn standard_gpmf_survives_declining_extensions() {
        // DEVC -> STRM -> one standard signed-i16 GYRO vector, padded to 4 bytes.
        let data = b"DEVC\0\x04\0\x06STRM\0\x04\0\x04GYROs\x06\0\x01\0\x01\0\x02\0\x03\0\0";
        let extension = DecliningExtension;
        let baseline = parse_file(data).expect("standard GPMF remains supported");
        assert_eq!(baseline.camera_brand.as_deref(), Some("GoPro"));
        assert_eq!(baseline.imu_samples.len(), 1);
        let sliced = parse_file_with_extensions(data, &[&extension]).unwrap();
        assert_eq!(sliced.imu_samples.len(), baseline.imu_samples.len());
        let mut reader = std::io::Cursor::new(data);
        let streamed = parse_from_reader(&mut reader, data.len(), &[&extension]).unwrap();
        assert_eq!(streamed.imu_samples.len(), baseline.imu_samples.len());
        assert!(probe(data));
    }
    struct StreamingExtension;

    impl ExtensionParser for StreamingExtension {
        fn try_parse(&self, _data: &[u8], _filepath: &str) -> Result<MediaTelemetry, ParseError> {
            Err(ParseError::UnsupportedFormat)
        }

        fn try_parse_reader(
            &self,
            _reader: &mut dyn ReadSeek,
            file_size: u64,
            _filepath: &str,
        ) -> Result<MediaTelemetry, ParseError> {
            assert!(file_size > 2 * 1024 * 1024 * 1024);
            Ok(MediaTelemetry {
                camera_brand: Some("streaming-extension".to_string()),
                ..Default::default()
            })
        }
    }

    #[test]
    fn large_files_use_streaming_extensions() {
        let mut reader = std::io::Cursor::new(Vec::<u8>::new());
        let extension = StreamingExtension;
        let telemetry = parse_from_reader(&mut reader, 2 * 1024 * 1024 * 1024 + 1, &[&extension])
            .expect("streaming extension should claim large files");

        assert_eq!(
            telemetry.camera_brand.as_deref(),
            Some("streaming-extension")
        );
    }

    struct RejectingExtension;

    impl ExtensionParser for RejectingExtension {
        fn try_parse(&self, _data: &[u8], _filepath: &str) -> Result<MediaTelemetry, ParseError> {
            Err(ParseError::MalformedData(
                "corrupt-signature-claimed".to_string(),
            ))
        }

        fn try_parse_reader(
            &self,
            _reader: &mut dyn ReadSeek,
            _file_size: u64,
            _filepath: &str,
        ) -> Result<MediaTelemetry, ParseError> {
            Err(ParseError::MalformedData(
                "corrupt-signature-claimed".to_string(),
            ))
        }
    }

    #[test]
    fn extension_rejection_error_propagates() {
        let extension = RejectingExtension;
        let mut reader = std::io::Cursor::new(vec![1, 2, 3, 4]);

        let res_reader = parse_from_reader(&mut reader, 4, &[&extension]);
        match res_reader {
            Err(ParseError::MalformedData(msg)) => assert_eq!(msg, "corrupt-signature-claimed"),
            _ => panic!("expected MalformedData"),
        }

        let res_file = parse_file_with_extensions(&[1, 2, 3, 4], &[&extension]);
        match res_file {
            Err(ParseError::MalformedData(msg)) => assert_eq!(msg, "corrupt-signature-claimed"),
            _ => panic!("expected MalformedData"),
        }
    }
}
