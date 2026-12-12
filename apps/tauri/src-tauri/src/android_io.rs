#[cfg(any(target_os = "android", test))]
use std::borrow::Cow;

#[cfg(any(target_os = "android", test))]
use tauri::ipc::InvokeBody;

#[cfg(any(target_os = "android", test))]
const MAX_MEDIA_RANGE_BYTES: u64 = 16 * 1024 * 1024;

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn android_pick_media(
    app: tauri::AppHandle,
    multiple: bool,
    mime_types: Vec<String>,
) -> Result<Vec<rimecut_android_activity_plugin::MediaGrantMetadata>, String> {
    use rimecut_android_activity_plugin::AndroidActivityExt;

    app.android_activity()
        .pick_media_with_metadata(multiple, mime_types)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn android_pick_media(
    _app: tauri::AppHandle,
    _multiple: bool,
    _mime_types: Vec<String>,
) -> Result<Vec<String>, String> {
    Err("platform-not-supported".to_owned())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn android_pick_export(
    app: tauri::AppHandle,
    default_name: String,
    mime_type: String,
) -> Result<String, String> {
    use rimecut_android_activity_plugin::AndroidActivityExt;

    app.android_activity()
        .pick_export_with_mime(default_name, mime_type)
        .await
        .map(|grant| grant.uri)
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_media_source_size(app: tauri::AppHandle, uri: String) -> Result<u64, String> {
    use rimecut_android_activity_plugin::AndroidActivityExt;
    use std::os::fd::FromRawFd;

    let descriptor = app
        .android_activity()
        .open_media_descriptor(&uri)
        .map_err(|error| error.to_string())?;
    // SAFETY: the Activity bridge transfers sole ownership of the detached
    // descriptor. File closes it exactly once on every return path.
    let file = unsafe { std::fs::File::from_raw_fd(descriptor.raw_fd) };
    media_descriptor_size(&file, descriptor.offset, descriptor.length)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_media_source_size(_app: tauri::AppHandle, _uri: String) -> Result<u64, String> {
    Err("platform-not-supported".to_owned())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_read_media_range(
    app: tauri::AppHandle,
    uri: String,
    start: u64,
    end: u64,
) -> Result<tauri::ipc::Response, String> {
    use rimecut_android_activity_plugin::AndroidActivityExt;
    use std::os::fd::FromRawFd;

    let descriptor = app
        .android_activity()
        .open_media_descriptor(&uri)
        .map_err(|error| error.to_string())?;
    // SAFETY: the Activity bridge transfers sole ownership of the detached
    // descriptor. File closes it exactly once after this bounded read.
    let file = unsafe { std::fs::File::from_raw_fd(descriptor.raw_fd) };
    let bytes = read_media_range(&file, descriptor.offset, descriptor.length, start, end)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_read_media_range(
    _app: tauri::AppHandle,
    _uri: String,
    _start: u64,
    _end: u64,
) -> Result<tauri::ipc::Response, String> {
    Err("platform-not-supported".to_owned())
}

#[cfg(any(target_os = "android", test))]
fn media_descriptor_size(
    file: &std::fs::File,
    descriptor_offset: i64,
    descriptor_length: i64,
) -> Result<u64, String> {
    let offset = u64::try_from(descriptor_offset)
        .map_err(|_| "Android media descriptor has a negative offset".to_owned())?;
    if descriptor_length >= 0 {
        return u64::try_from(descriptor_length)
            .map_err(|_| "Android media descriptor length overflow".to_owned());
    }
    file.metadata()
        .map_err(|error| format!("stat Android media descriptor: {error}"))?
        .len()
        .checked_sub(offset)
        .ok_or_else(|| "Android media descriptor offset exceeds file length".to_owned())
}

#[cfg(any(target_os = "android", test))]
fn read_media_range(
    file: &std::fs::File,
    descriptor_offset: i64,
    descriptor_length: i64,
    start: u64,
    end: u64,
) -> Result<Vec<u8>, String> {
    #[cfg(unix)]
    use std::os::unix::fs::FileExt;
    #[cfg(windows)]
    use std::os::windows::fs::FileExt;

    if end < start {
        return Err("Android media range end precedes start".to_owned());
    }
    let byte_length = end - start;
    if byte_length > MAX_MEDIA_RANGE_BYTES {
        return Err(format!(
            "Android media range exceeds {} byte limit",
            MAX_MEDIA_RANGE_BYTES
        ));
    }
    let source_size = media_descriptor_size(file, descriptor_offset, descriptor_length)?;
    if end > source_size {
        return Err(format!(
            "Android media range {start}..{end} exceeds source size {source_size}"
        ));
    }
    let absolute_start = u64::try_from(descriptor_offset)
        .map_err(|_| "Android media descriptor has a negative offset".to_owned())?
        .checked_add(start)
        .ok_or_else(|| "Android media range offset overflow".to_owned())?;
    let allocation = usize::try_from(byte_length)
        .map_err(|_| "Android media range is too large for this platform".to_owned())?;
    let mut bytes = vec![0; allocation];
    let mut filled = 0usize;
    while filled < bytes.len() {
        #[cfg(unix)]
        let read = file
            .read_at(
                &mut bytes[filled..],
                absolute_start + u64::try_from(filled).unwrap_or(u64::MAX),
            )
            .map_err(|error| format!("read Android media range: {error}"))?;
        #[cfg(windows)]
        let read = file
            .seek_read(
                &mut bytes[filled..],
                absolute_start + u64::try_from(filled).unwrap_or(u64::MAX),
            )
            .map_err(|error| format!("read Android media range: {error}"))?;
        #[cfg(not(any(unix, windows)))]
        let read = 0usize;
        if read == 0 {
            return Err(format!(
                "Android media range ended after {filled} of {} bytes",
                bytes.len()
            ));
        }
        filled += read;
    }
    Ok(bytes)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn android_pick_export(
    _app: tauri::AppHandle,
    _default_name: String,
    _mime_type: String,
) -> Result<String, String> {
    Err("platform-not-supported".to_owned())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_write_export_buffer(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
) -> Result<usize, String> {
    use rimecut_android_activity_plugin::AndroidActivityExt;
    use std::io::{Seek, SeekFrom, Write};
    use std::os::fd::FromRawFd;

    let uri = request
        .headers()
        .get("x-output-uri")
        .ok_or("missing x-output-uri header")?
        .to_str()
        .map_err(|error| error.to_string())?
        .to_owned();
    let bytes = decode_export_buffer_body(request.body())?;
    let descriptor = app
        .android_activity()
        .open_output_descriptor(&uri)
        .map_err(|error| error.to_string())?;

    // SAFETY: the Activity bridge explicitly transfers ownership of this
    // detached descriptor to the Rust consumer. `File` closes it exactly once.
    let mut output = unsafe { std::fs::File::from_raw_fd(descriptor.raw_fd) };
    let write_result = (|| -> std::io::Result<()> {
        if descriptor.offset > 0 {
            output.seek(SeekFrom::Start(descriptor.offset as u64))?;
        }
        output.write_all(bytes.as_ref())?;
        output.flush()
    })();
    drop(output);

    if let Err(error) = write_result {
        let _ = app.android_activity().complete_output_uri(&uri, true);
        return Err(format!("write export output: {error}"));
    }
    app.android_activity()
        .complete_output_uri(&uri, false)
        .map_err(|error| error.to_string())?;
    Ok(bytes.len())
}

#[cfg(any(target_os = "android", test))]
fn decode_export_buffer_body(body: &InvokeBody) -> Result<Cow<'_, [u8]>, String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(Cow::Borrowed(bytes.as_slice())),
        InvokeBody::Json(value) => {
            let values = value
                .as_array()
                .ok_or_else(|| "expected raw binary body or JSON byte array fallback".to_owned())?;
            let mut bytes = Vec::with_capacity(values.len());
            for value in values {
                let byte = value
                    .as_u64()
                    .filter(|value| *value <= u8::MAX as u64)
                    .ok_or_else(|| "JSON byte array contains a value outside 0..=255".to_owned())?;
                bytes.push(byte as u8);
            }
            Ok(Cow::Owned(bytes))
        }
    }
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_write_export_buffer(
    _request: tauri::ipc::Request<'_>,
    _app: tauri::AppHandle,
) -> Result<usize, String> {
    Err("platform-not-supported".to_owned())
}

#[cfg(test)]
mod tests {
    use super::{decode_export_buffer_body, media_descriptor_size, read_media_range};
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tauri::ipc::InvokeBody;

    static NEXT_FIXTURE_ID: AtomicU64 = AtomicU64::new(0);

    fn fixture_file(bytes: &[u8]) -> (std::fs::File, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!(
            "rimecut-android-media-range-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT_FIXTURE_ID.fetch_add(1, Ordering::Relaxed),
        ));
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        file.write_all(bytes).unwrap();
        file.flush().unwrap();
        (file, path)
    }

    #[test]
    fn accepts_raw_binary_body() {
        let body = InvokeBody::Raw(vec![1, 2, 3]);
        assert_eq!(
            decode_export_buffer_body(&body).unwrap().as_ref(),
            &[1, 2, 3]
        );
    }

    #[test]
    fn accepts_post_message_json_byte_array_fallback() {
        let body = InvokeBody::Json(serde_json::json!([1, 2, 255]));
        assert_eq!(
            decode_export_buffer_body(&body).unwrap().as_ref(),
            &[1, 2, 255]
        );
    }

    #[test]
    fn rejects_invalid_json_byte_array() {
        let body = InvokeBody::Json(serde_json::json!([1, 256]));
        assert_eq!(
            decode_export_buffer_body(&body).unwrap_err(),
            "JSON byte array contains a value outside 0..=255"
        );
    }

    #[test]
    fn descriptor_size_honours_finite_length_and_offset_fallback() {
        let (file, path) = fixture_file(b"prefixPAYLOADsuffix");
        assert_eq!(media_descriptor_size(&file, 6, 7).unwrap(), 7);
        assert_eq!(media_descriptor_size(&file, 6, -1).unwrap(), 13);
        drop(file);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn reads_exact_range_relative_to_descriptor_offset() {
        let (file, path) = fixture_file(b"prefixPAYLOADsuffix");
        assert_eq!(read_media_range(&file, 6, 7, 1, 4).unwrap(), b"AYL");
        drop(file);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn rejects_invalid_or_out_of_bounds_media_ranges() {
        let (file, path) = fixture_file(b"0123456789");
        assert!(read_media_range(&file, 0, 10, 8, 4)
            .unwrap_err()
            .contains("end precedes start"));
        assert!(read_media_range(&file, 0, 10, 9, 11)
            .unwrap_err()
            .contains("exceeds source size"));
        drop(file);
        std::fs::remove_file(path).unwrap();
    }
}
