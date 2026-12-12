//! Platform-neutral media type admission by filename extension.

/// Return the media category for the final filename extension.
///
/// Matching is case-insensitive and follows JavaScript's `split(".").pop()`
/// semantics: names without a non-empty final extension return `None`.
pub fn media_type_from_extension(name: &str) -> Option<String> {
    let extension = name.rsplit('.').next()?.to_ascii_lowercase();
    if extension.is_empty() {
        return None;
    }
    let media_type = match extension.as_str() {
        "mp4" | "webm" | "mov" | "avi" | "mkv" | "m4v" | "mts" => "video",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "tiff" => "image",
        "mp3" | "wav" | "ogg" | "aac" | "flac" | "m4a" => "audio",
        _ => return None,
    };
    Some(media_type.to_owned())
}

#[cfg(test)]
mod tests {
    use super::media_type_from_extension;

    #[test]
    fn returns_each_media_type() {
        assert_eq!(media_type_from_extension("clip.mp4"), Some("video".into()));
        assert_eq!(media_type_from_extension("photo.png"), Some("image".into()));
        assert_eq!(media_type_from_extension("track.mp3"), Some("audio".into()));
    }

    #[test]
    fn handles_unknown_and_missing_extensions() {
        assert_eq!(media_type_from_extension("clip.xyz"), None);
        assert_eq!(media_type_from_extension("clip"), None);
        assert_eq!(media_type_from_extension("clip."), None);
    }

    #[test]
    fn matches_uppercase_names() {
        assert_eq!(media_type_from_extension("CLIP.MP4"), Some("video".into()));
    }
}
