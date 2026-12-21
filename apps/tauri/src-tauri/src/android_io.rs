#[cfg(any(target_os = "android", test))]
use std::borrow::Cow;
#[cfg(any(target_os = "android", test))]
use std::collections::HashMap;
#[cfg(any(target_os = "android", test))]
use std::io::{Seek, SeekFrom, Write};
#[cfg(target_os = "android")]
use std::sync::OnceLock;

#[cfg(any(target_os = "android", test))]
use parking_lot::Mutex;
#[cfg(any(target_os = "android", test))]
use tauri::ipc::InvokeBody;

#[cfg(any(target_os = "android", test))]
const MAX_MEDIA_RANGE_BYTES: u64 = 16 * 1024 * 1024;

#[cfg(any(target_os = "android", test))]
struct ActiveExportWrite {
    file: std::fs::File,
    base_offset: u64,
}

#[cfg(any(target_os = "android", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ExportWriteHeaders {
    position: Option<u64>,
    is_final: bool,
    abort: bool,
}

#[cfg(any(target_os = "android", test))]
fn parse_export_write_headers(
    headers: &tauri::http::HeaderMap,
) -> Result<(String, ExportWriteHeaders), String> {
    let uri = headers
        .get("x-output-uri")
        .ok_or("missing x-output-uri header")?
        .to_str()
        .map_err(|error| error.to_string())?
        .to_owned();
    if uri.is_empty() {
        return Err("x-output-uri header must not be empty".to_owned());
    }
    let parse_flag = |name: &str, default: bool| -> Result<bool, String> {
        let Some(raw) = headers.get(name) else {
            return Ok(default);
        };
        match raw.to_str().map_err(|error| error.to_string())? {
            "1" | "true" => Ok(true),
            "0" | "false" => Ok(false),
            other => Err(format!("invalid {name} header value: {other}")),
        }
    };
    let position = match headers.get("x-output-position") {
        Some(raw) => Some(
            raw.to_str()
                .map_err(|error| error.to_string())?
                .parse::<u64>()
                .map_err(|error| format!("invalid x-output-position header: {error}"))?,
        ),
        None => None,
    };
    Ok((
        uri,
        ExportWriteHeaders {
            position,
            is_final: parse_flag("x-output-final", true)?,
            abort: parse_flag("x-output-abort", false)?,
        },
    ))
}

#[cfg(any(target_os = "android", test))]
fn apply_export_write_step<OpenFn, CompleteFn>(
    active_writes: &Mutex<HashMap<String, ActiveExportWrite>>,
    uri: &str,
    options: ExportWriteHeaders,
    bytes: &[u8],
    open_descriptor: OpenFn,
    complete_uri: CompleteFn,
) -> Result<usize, String>
where
    OpenFn: FnOnce(&str) -> Result<(std::fs::File, u64), String>,
    CompleteFn: FnOnce(&str, bool) -> Result<(), String>,
{
    if options.abort {
        let had_active = active_writes.lock().remove(uri).is_some();
        if had_active {
            let _ = complete_uri(uri, true);
        } else {
            // Even before the first chunk detached an FD, releasing a selected
            // grant cleans up the empty SAF document.
            let _ = complete_uri(uri, true);
        }
        return Ok(0);
    }

    let mut writes = active_writes.lock();
    if !writes.contains_key(uri) {
        let (mut file, base_offset) = open_descriptor(uri)?;
        if let Err(error) = (|| -> std::io::Result<()> {
            file.set_len(base_offset)?;
            file.seek(SeekFrom::Start(base_offset))?;
            Ok(())
        })() {
            drop(file);
            let _ = complete_uri(uri, true);
            return Err(format!("prepare export output: {error}"));
        }
        writes.insert(uri.to_owned(), ActiveExportWrite { file, base_offset });
    }

    let write_result = {
        let Some(entry) = writes.get_mut(uri) else {
            return Err("active export output entry disappeared".to_owned());
        };
        (|| -> std::io::Result<()> {
            if let Some(position) = options.position {
                let target = entry.base_offset.checked_add(position).ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "export write position overflow",
                    )
                })?;
                entry.file.seek(SeekFrom::Start(target))?;
            }
            entry.file.write_all(bytes)?;
            if options.is_final {
                entry.file.flush()?;
            }
            Ok(())
        })()
    };

    if let Err(error) = write_result {
        let removed = writes.remove(uri);
        drop(removed);
        drop(writes);
        let _ = complete_uri(uri, true);
        return Err(format!("write export output: {error}"));
    }

    if options.is_final {
        let removed = writes.remove(uri);
        drop(removed);
        drop(writes);
        complete_uri(uri, false)?;
    }

    Ok(bytes.len())
}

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
fn active_android_export_writes() -> &'static Mutex<HashMap<String, ActiveExportWrite>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, ActiveExportWrite>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_write_export_buffer(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
) -> Result<usize, String> {
    use rimecut_android_activity_plugin::AndroidActivityExt;
    use std::os::fd::FromRawFd;

    let (uri, options) = parse_export_write_headers(request.headers())?;
    let bytes = if options.abort {
        Cow::Borrowed(&[][..])
    } else {
        decode_export_buffer_body(request.body())?
    };
    apply_export_write_step(
        active_android_export_writes(),
        &uri,
        options,
        bytes.as_ref(),
        |target_uri| {
            let descriptor = app
                .android_activity()
                .open_output_descriptor(target_uri)
                .map_err(|error| error.to_string())?;
            let base_offset = u64::try_from(descriptor.offset.max(0))
                .map_err(|_| "Android output descriptor has an invalid offset".to_owned())?;
            // SAFETY: the Activity bridge explicitly transfers ownership of this
            // detached descriptor to the Rust consumer. `File` closes it once.
            let file = unsafe { std::fs::File::from_raw_fd(descriptor.raw_fd) };
            Ok((file, base_offset))
        },
        |target_uri, delete| {
            app.android_activity()
                .complete_output_uri(target_uri, delete)
                .map_err(|error| error.to_string())
        },
    )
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
    use super::{
        apply_export_write_step, decode_export_buffer_body, media_descriptor_size,
        parse_export_write_headers, read_media_range, ActiveExportWrite, ExportWriteHeaders,
    };
    use parking_lot::Mutex;
    use std::collections::HashMap;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tauri::http::{HeaderMap, HeaderValue};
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

    #[test]
    fn parses_single_shot_and_streaming_export_headers() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-output-uri",
            HeaderValue::from_static("content://media/out.mp4"),
        );
        let (uri, parsed) = parse_export_write_headers(&headers).unwrap();
        assert_eq!(uri, "content://media/out.mp4");
        assert_eq!(
            parsed,
            ExportWriteHeaders {
                position: None,
                is_final: true,
                abort: false,
            }
        );

        headers.insert("x-output-final", HeaderValue::from_static("0"));
        headers.insert("x-output-position", HeaderValue::from_static("4096"));
        let (_, streaming) = parse_export_write_headers(&headers).unwrap();
        assert_eq!(
            streaming,
            ExportWriteHeaders {
                position: Some(4096),
                is_final: false,
                abort: false,
            }
        );
    }

    #[test]
    fn streams_multi_chunk_and_positioned_writes_then_completes_once() {
        let active: Mutex<HashMap<String, ActiveExportWrite>> = Mutex::new(HashMap::new());
        let (file, path) = fixture_file(b"stale-bytes");
        let completions: Mutex<Vec<(String, bool)>> = Mutex::new(Vec::new());
        let uri = "content://media/video/1";

        apply_export_write_step(
            &active,
            uri,
            ExportWriteHeaders {
                position: None,
                is_final: false,
                abort: false,
            },
            b"XXXXDATA",
            |_| Ok((file, 0)),
            |u, del| {
                completions.lock().push((u.to_owned(), del));
                Ok(())
            },
        )
        .unwrap();
        assert!(completions.lock().is_empty());

        // Positioned MP4 header back-patch followed by final commit.
        apply_export_write_step(
            &active,
            uri,
            ExportWriteHeaders {
                position: Some(0),
                is_final: true,
                abort: false,
            },
            b"ftyp",
            |_| panic!("must reuse open descriptor"),
            |u, del| {
                completions.lock().push((u.to_owned(), del));
                Ok(())
            },
        )
        .unwrap();

        assert_eq!(&*completions.lock(), &[(uri.to_owned(), false)]);
        assert_eq!(std::fs::read(&path).unwrap(), b"ftypDATA");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn abort_closes_active_descriptor_and_requests_output_deletion() {
        let active: Mutex<HashMap<String, ActiveExportWrite>> = Mutex::new(HashMap::new());
        let (file, path) = fixture_file(b"");
        let completions: Mutex<Vec<(String, bool)>> = Mutex::new(Vec::new());
        let uri = "content://media/video/2";

        apply_export_write_step(
            &active,
            uri,
            ExportWriteHeaders {
                position: None,
                is_final: false,
                abort: false,
            },
            b"partial",
            |_| Ok((file, 0)),
            |_, _| Ok(()),
        )
        .unwrap();

        apply_export_write_step(
            &active,
            uri,
            ExportWriteHeaders {
                position: None,
                is_final: false,
                abort: true,
            },
            &[],
            |_| panic!("abort must not open descriptor"),
            |u, del| {
                completions.lock().push((u.to_owned(), del));
                Ok(())
            },
        )
        .unwrap();

        assert!(active.lock().is_empty());
        assert_eq!(&*completions.lock(), &[(uri.to_owned(), true)]);
        std::fs::remove_file(path).unwrap();
    }
}
