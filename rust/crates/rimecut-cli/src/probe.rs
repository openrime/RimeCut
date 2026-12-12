//! `rimecut-cli probe` — media file report (docs/rimecut-cli-for-agent.md
//! §8: `probe <file>` → 媒体信息 JSON).
//!
//! Phase 1 scope: images decode via the `image` crate (kind, dimensions);
//! video/audio containers are classified by magic bytes with the container
//! name reported. Detailed video metadata (frame rate, streams, duration)
//! arrives with the Phase 3 worker decode path — reporting guesses now
//! would create a contract agents learn to rely on and we'd have to keep.

use crate::error::CliError;
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct ProbeReport {
    /// Absolute-normalised file path as given.
    pub path: String,
    /// `image`, `video`, `audio`, or `unknown`.
    pub kind: &'static str,
    /// Decoded byte length.
    pub bytes: u64,
    /// Image pixel dimensions (images only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<Dimensions>,
    /// Container/codec family detected from magic bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<&'static str>,
    /// Format hint for images (e.g. `png`, `jpeg`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_format: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Dimensions {
    pub width: u32,
    pub height: u32,
}

/// Probe a media file and return the JSON-ready report.
pub fn probe_file(path: &str) -> Result<ProbeReport, CliError> {
    let metadata =
        std::fs::metadata(path).map_err(|error| CliError::ProjectIo(format!("{path}: {error}")))?;
    if !metadata.is_file() {
        return Err(CliError::ProjectInvalid(format!("{path}: not a file")));
    }
    let bytes = metadata.len();

    // Images: decode header only via the image crate (cheap, no pixel
    // load). Failure falls through to container sniffing so video files
    // do not surface as spurious errors.
    if let Ok((width, height)) = image::image_dimensions(path) {
        let image_format = image::ImageFormat::from_path(path)
            .ok()
            .map(|format| format!("{format:?}").to_lowercase());
        return Ok(ProbeReport {
            path: path.to_string(),
            kind: "image",
            bytes,
            dimensions: Some(Dimensions { width, height }),
            container: None,
            image_format,
        });
    }

    let mut header = [0u8; 12];
    let read = std::fs::File::open(path)
        .and_then(|mut file| std::io::Read::read_exact(&mut file, &mut header))
        .is_ok();
    let container = if read { sniff_container(&header) } else { None };
    let kind = match container {
        Some("mp4" | "mov" | "mkv" | "webm" | "avi") => "video",
        Some("wav" | "mp3" | "flac" | "m4a" | "aac" | "ogg") => "audio",
        _ => "unknown",
    };
    Ok(ProbeReport {
        path: path.to_string(),
        kind,
        bytes,
        dimensions: None,
        container,
        image_format: None,
    })
}

/// Best-effort container detection from the first bytes. Only signatures
/// that are unambiguous at offset 0 (or the mp4 `ftyp` at offset 4) are
/// reported; anything else stays `None` rather than guessed.
fn sniff_container(header: &[u8; 12]) -> Option<&'static str> {
    // EBML header: matroska / webm family. `webm` distinguishes itself
    // by codec constraints inside the container, not the magic bytes;
    // reporting the family name is the honest bound.
    if header.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return Some("mkv");
    }
    // RIFF<size>WAVE / RIFF<size>AVI.
    if header.starts_with(b"RIFF") {
        return match &header[8..12] {
            b"WAVE" => Some("wav"),
            b"AVI " => Some("avi"),
            _ => None,
        };
    }
    // mp4/mov: size(4) "ftyp" brand(4).
    if &header[4..8] == b"ftyp" {
        return match &header[8..12] {
            b"qt  " => Some("mov"),
            _ => Some("mp4"),
        };
    }
    match header {
        [0xFF, 0xFB, ..] | [0xFF, 0xF3, ..] | [0xFF, 0xF2, ..] => Some("mp3"),
        [0x49, 0x44, 0x33, ..] => Some("mp3"), // ID3v2 tag leads MPEG audio
        [0x66, 0x4C, 0x61, 0x43, ..] => Some("flac"),
        [0x4F, 0x67, 0x67, 0x53, ..] => Some("ogg"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_mp4_and_mov_from_ftyp_brand() {
        let mut mp4 = [0u8; 12];
        mp4[4..8].copy_from_slice(b"ftyp");
        mp4[8..12].copy_from_slice(b"isom");
        assert_eq!(sniff_container(&mp4), Some("mp4"));

        let mut mov = [0u8; 12];
        mov[4..8].copy_from_slice(b"ftyp");
        mov[8..12].copy_from_slice(b"qt  ");
        assert_eq!(sniff_container(&mov), Some("mov"));
    }

    #[test]
    fn sniffs_wave_and_avi_from_riff_fourcc() {
        let mut wav = [0u8; 12];
        wav[0..4].copy_from_slice(b"RIFF");
        wav[8..12].copy_from_slice(b"WAVE");
        assert_eq!(sniff_container(&wav), Some("wav"));

        let mut avi = [0u8; 12];
        avi[0..4].copy_from_slice(b"RIFF");
        avi[8..12].copy_from_slice(b"AVI ");
        assert_eq!(sniff_container(&avi), Some("avi"));
    }

    #[test]
    fn unknown_headers_stay_none() {
        assert_eq!(sniff_container(&[0u8; 12]), None);
        let mut junk = [0u8; 12];
        junk[0..4].copy_from_slice(b"JUNK");
        assert_eq!(sniff_container(&junk), None);
    }

    #[test]
    fn probes_a_real_png_end_to_end() {
        let dir = std::env::temp_dir().join("rimecut-probe-test");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("px.png");
        let img = image::RgbaImage::from_raw(3, 5, vec![255; 3 * 5 * 4]).unwrap();
        img.save_with_format(&path, image::ImageFormat::Png)
            .unwrap();
        let report = probe_file(path.to_str().unwrap()).unwrap();
        assert_eq!(report.kind, "image");
        assert_eq!(report.dimensions.as_ref().unwrap().width, 3);
        assert_eq!(report.dimensions.as_ref().unwrap().height, 5);
        let _ = std::fs::remove_file(&path);
    }
}
