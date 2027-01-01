//! Unified atomic file output and staged delivery shared by Native and WebCodecs exports.
//!
//! Both export backends on Tauri write through [`AtomicFileOutput`]:
//! - `NativeExportDriver` passes [`AtomicFileOutput::temp_path`] to `export_begin` and
//!   calls [`AtomicFileOutput::commit`] after `export_finish`.
//! - WebCodecs (`worker-exporter` / `PathChunkSink` / `writeExportBlob`) streams raw
//!   binary chunks through [`export_write_file_buffer`], which writes positioned slices
//!   into [`AtomicFileOutput::temp_path`] without JSON `number[]` serialization and
//!   calls [`AtomicFileOutput::commit`] on completion.
//!
//! Sibling temporary files preserve the destination container extension (for example,
//! `.clip.job-1.tmp.mp4`) so Media Foundation `MFCreateSinkWriterFromURL` and Apple
//! `AVAssetWriter` observe the expected `.mp4` suffix while `std::fs::rename` stays an
//! `O(1)` same-directory atomic replacement.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use rimecut_headless::{EngineError, EngineErrorCode};
use serde::Serialize;
use tauri::ipc::InvokeBody;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_fs::FsExt;

use super::HeadlessRuntime;

const DELIVERY_STAGE_SUBDIR: &str = "deliver";
#[cfg(target_os = "android")]
const ANDROID_STAGE_COPY_CHUNK_BYTES: usize = 4 * 1024 * 1024;

fn sanitize_token(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "tmp".to_owned()
    } else {
        cleaned
    }
}

/// Compute a sibling temporary path in the exact same directory as `final_path`,
/// preserving any trailing file extension so container-sensitive native muxers
/// (`MFCreateSinkWriterFromURL`, `AVAssetWriter`) observe the real extension.
pub(crate) fn sibling_temp_path(final_path: &Path, token: &str) -> Result<PathBuf, String> {
    if final_path.as_os_str().is_empty() {
        return Err("export destination path is empty".to_owned());
    }
    let file_name = final_path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| {
            format!(
                "export destination path has no valid UTF-8 filename: {}",
                final_path.display()
            )
        })?;
    let parent = final_path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let safe_token = sanitize_token(token);
    let temp_name = match (
        final_path.file_stem().and_then(|stem| stem.to_str()),
        final_path.extension().and_then(|ext| ext.to_str()),
    ) {
        (Some(stem), Some(ext)) if !stem.is_empty() && !ext.is_empty() => {
            format!(".{stem}.{safe_token}.tmp.{ext}")
        }
        _ => format!(".{file_name}.{safe_token}.tmp"),
    };
    Ok(parent.join(temp_name))
}

/// RAII atomic sibling-file transaction. Any pre-existing file at `final_path`
/// remains untouched until [`Self::commit`] atomically replaces it; dropping
/// without committing removes only `temp_path`.
#[derive(Debug)]
pub(crate) struct AtomicFileOutput {
    final_path: PathBuf,
    temp_path: PathBuf,
    armed: bool,
}

impl AtomicFileOutput {
    pub(crate) fn prepare(final_path: &Path, token: &str) -> Result<Self, String> {
        let temp_path = sibling_temp_path(final_path, token)?;
        if let Some(parent) = temp_path
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty() && *dir != Path::new("."))
        {
            std::fs::create_dir_all(parent).map_err(|error| {
                format!(
                    "cannot create export destination directory {}: {error}",
                    parent.display()
                )
            })?;
        }
        match std::fs::remove_file(&temp_path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!(
                    "cannot clear stale temporary export file {}: {error}",
                    temp_path.display()
                ));
            }
        }
        Ok(Self {
            final_path: final_path.to_path_buf(),
            temp_path,
            armed: true,
        })
    }

    pub(crate) fn temp_path(&self) -> &Path {
        &self.temp_path
    }

    pub(crate) fn commit(&mut self) -> Result<u64, String> {
        if !self.armed {
            return Err("atomic export output was already settled".to_owned());
        }
        let metadata = std::fs::metadata(&self.temp_path).map_err(|error| {
            format!(
                "temporary export output {} is not readable: {error}",
                self.temp_path.display()
            )
        })?;
        if !metadata.is_file() {
            self.abort();
            return Err(format!(
                "temporary export output {} is not a regular file",
                self.temp_path.display()
            ));
        }
        let byte_length = metadata.len();
        if byte_length == 0 {
            self.abort();
            return Err("export sink contains no finalized media bytes".to_owned());
        }
        std::fs::rename(&self.temp_path, &self.final_path).map_err(|error| {
            format!(
                "cannot commit export output {} to {}: {error}",
                self.temp_path.display(),
                self.final_path.display()
            )
        })?;
        self.armed = false;
        Ok(byte_length)
    }

    pub(crate) fn abort(&mut self) {
        if self.armed {
            self.armed = false;
            let _ = std::fs::remove_file(&self.temp_path);
        }
    }
}

impl Drop for AtomicFileOutput {
    fn drop(&mut self) {
        self.abort();
    }
}

struct ActiveByteFileWrite {
    file: std::fs::File,
    atomic: AtomicFileOutput,
    final_path_key: String,
    cursor: u64,
    max_written: u64,
}

const MAX_REMEMBERED_ABORTED_SINKS: usize = 256;

#[derive(Default)]
struct ByteExportSinkState {
    active: HashMap<String, ActiveByteFileWrite>,
    aborted_ids: HashSet<String>,
    aborted_order: VecDeque<String>,
}

impl ByteExportSinkState {
    fn remember_aborted(&mut self, sink_id: &str) {
        if self.aborted_ids.insert(sink_id.to_owned()) {
            self.aborted_order.push_back(sink_id.to_owned());
            while self.aborted_order.len() > MAX_REMEMBERED_ABORTED_SINKS {
                if let Some(oldest) = self.aborted_order.pop_front() {
                    self.aborted_ids.remove(&oldest);
                }
            }
        }
    }
}

fn normalized_sink_path_key(path: &Path) -> String {
    let normalized = std::fs::canonicalize(path)
        .or_else(|_| {
            let parent = path
                .parent()
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no parent"))?;
            let file_name = path
                .file_name()
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no filename"))?;
            Ok::<PathBuf, std::io::Error>(std::fs::canonicalize(parent)?.join(file_name))
        })
        .unwrap_or_else(|_| path.to_path_buf());
    plain_sink_path_key(&normalized)
}

fn plain_sink_path_key(path: &Path) -> String {
    let plain = plain_display_path(path);
    #[cfg(windows)]
    {
        plain.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        plain
    }
}

#[derive(Default)]
pub(crate) struct ByteExportSinkRegistry {
    state: Mutex<ByteExportSinkState>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileWriteHeaders {
    pub sink_id: String,
    pub path: PathBuf,
    pub position: Option<u64>,
    pub is_final: bool,
    pub abort: bool,
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Percent-decode an ASCII HTTP header value back into a UTF-8 string so CJK and
/// Unicode file paths cross binary command headers without loss.
pub(crate) fn percent_decode_utf8(encoded: &str) -> Result<String, String> {
    let raw = encoded.as_bytes();
    let mut out = Vec::with_capacity(raw.len());
    let mut index = 0usize;
    while index < raw.len() {
        if raw[index] == b'%' {
            if index + 2 >= raw.len() {
                return Err("truncated percent-escape in header path".to_owned());
            }
            let hi = hex_nibble(raw[index + 1])
                .ok_or_else(|| "invalid hex digit in header path".to_owned())?;
            let lo = hex_nibble(raw[index + 2])
                .ok_or_else(|| "invalid hex digit in header path".to_owned())?;
            out.push((hi << 4) | lo);
            index += 3;
        } else {
            out.push(raw[index]);
            index += 1;
        }
    }
    String::from_utf8(out).map_err(|error| format!("header path is not valid UTF-8: {error}"))
}

pub(crate) fn parse_file_write_headers(
    headers: &tauri::http::HeaderMap,
) -> Result<FileWriteHeaders, String> {
    let raw_path = headers
        .get("x-output-path")
        .ok_or_else(|| "missing x-output-path header".to_owned())?
        .to_str()
        .map_err(|error| format!("invalid x-output-path header: {error}"))?;
    let decoded_path = percent_decode_utf8(raw_path)?;
    if decoded_path.trim().is_empty() {
        return Err("x-output-path header must not be empty".to_owned());
    }
    let sink_id = match headers.get("x-output-sink-id") {
        Some(raw) => {
            let text = raw
                .to_str()
                .map_err(|error| format!("invalid x-output-sink-id header: {error}"))?;
            let decoded = percent_decode_utf8(text)?;
            if decoded.trim().is_empty() {
                decoded_path.clone()
            } else {
                decoded
            }
        }
        None => decoded_path.clone(),
    };
    let parse_flag = |name: &str, default: bool| -> Result<bool, String> {
        let Some(raw) = headers.get(name) else {
            return Ok(default);
        };
        match raw
            .to_str()
            .map_err(|error| format!("invalid {name} header: {error}"))?
        {
            "1" | "true" => Ok(true),
            "0" | "false" => Ok(false),
            other => Err(format!("invalid {name} header value: {other}")),
        }
    };
    let position = match headers.get("x-output-position") {
        Some(raw) => Some(
            raw.to_str()
                .map_err(|error| format!("invalid x-output-position header: {error}"))?
                .parse::<u64>()
                .map_err(|error| format!("invalid x-output-position header: {error}"))?,
        ),
        None => None,
    };
    Ok(FileWriteHeaders {
        sink_id,
        path: PathBuf::from(decoded_path),
        position,
        is_final: parse_flag("x-output-final", true)?,
        abort: parse_flag("x-output-abort", false)?,
    })
}

pub(crate) fn decode_binary_body<'a>(body: &'a InvokeBody) -> Result<Cow<'a, [u8]>, String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(Cow::Borrowed(bytes.as_slice())),
        InvokeBody::Json(value) => {
            let values = value
                .as_array()
                .ok_or_else(|| "expected raw binary body or JSON byte array fallback".to_owned())?;
            let mut bytes = Vec::with_capacity(values.len());
            for entry in values {
                let byte = entry
                    .as_u64()
                    .filter(|candidate| *candidate <= u64::from(u8::MAX))
                    .ok_or_else(|| "JSON byte array contains a value outside 0..=255".to_owned())?;
                bytes.push(byte as u8);
            }
            Ok(Cow::Owned(bytes))
        }
    }
}

impl ByteExportSinkRegistry {
    pub(crate) fn apply_step(
        &self,
        options: &FileWriteHeaders,
        bytes: &[u8],
    ) -> Result<u64, String> {
        if options.abort {
            let mut state = self.state.lock();
            state.remember_aborted(&options.sink_id);
            if let Some(mut removed) = state.active.remove(&options.sink_id) {
                drop(removed.file);
                removed.atomic.abort();
            }
            return Ok(0);
        }

        let mut state = self.state.lock();
        if state.aborted_ids.contains(&options.sink_id) {
            return Err(format!(
                "export sink {} was already aborted",
                options.sink_id
            ));
        }
        if !state.active.contains_key(&options.sink_id) {
            let mut atomic = AtomicFileOutput::prepare(&options.path, &options.sink_id)?;
            let final_path_key = normalized_sink_path_key(&options.path);
            let file = match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(atomic.temp_path())
            {
                Ok(file) => file,
                Err(error) => {
                    atomic.abort();
                    return Err(format!(
                        "cannot open temporary export file {}: {error}",
                        atomic.temp_path().display()
                    ));
                }
            };
            state.active.insert(
                options.sink_id.clone(),
                ActiveByteFileWrite {
                    file,
                    atomic,
                    final_path_key,
                    cursor: 0,
                    max_written: 0,
                },
            );
        }

        let write_outcome = {
            let Some(entry) = state.active.get_mut(&options.sink_id) else {
                return Err("active export file sink disappeared".to_owned());
            };
            if plain_sink_path_key(&entry.atomic.final_path) != plain_sink_path_key(&options.path)
                && entry.final_path_key != normalized_sink_path_key(&options.path)
            {
                return Err(format!(
                    "export sink {} changed destination path mid-stream",
                    options.sink_id
                ));
            }
            (|| -> std::io::Result<u64> {
                if let Some(position) = options.position {
                    if position != entry.cursor {
                        entry.file.seek(SeekFrom::Start(position))?;
                        entry.cursor = position;
                    }
                }
                if !bytes.is_empty() {
                    entry.file.write_all(bytes)?;
                    let len = u64::try_from(bytes.len()).map_err(|_| {
                        std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            "export write chunk length overflow",
                        )
                    })?;
                    entry.cursor = entry.cursor.checked_add(len).ok_or_else(|| {
                        std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            "export write cursor overflow",
                        )
                    })?;
                    entry.max_written = entry.max_written.max(entry.cursor);
                }
                if options.is_final {
                    entry.file.flush()?;
                }
                Ok(entry.max_written)
            })()
        };

        if let Err(error) = write_outcome {
            if let Some(mut removed) = state.active.remove(&options.sink_id) {
                drop(removed.file);
                removed.atomic.abort();
            }
            return Err(format!("write export file failed: {error}"));
        }

        if options.is_final {
            let Some(removed) = state.active.remove(&options.sink_id) else {
                return Err("active export file sink disappeared before commit".to_owned());
            };
            drop(state);
            let ActiveByteFileWrite {
                file, mut atomic, ..
            } = removed;
            drop(file);
            return atomic.commit();
        }

        write_outcome.map_err(|error| error.to_string())
    }

    pub(crate) fn abort_by_final_path(&self, final_path: &Path) {
        let target_key = normalized_sink_path_key(final_path);
        let mut state = self.state.lock();
        let matching_keys: Vec<String> = state
            .active
            .iter()
            .filter(|(_, entry)| entry.final_path_key == target_key)
            .map(|(key, _)| key.clone())
            .collect();
        for key in matching_keys {
            state.remember_aborted(&key);
            if let Some(mut entry) = state.active.remove(&key) {
                drop(entry.file);
                entry.atomic.abort();
            }
        }
    }

    pub(crate) fn abort_all(&self) {
        let mut state = self.state.lock();
        let drained: Vec<(String, ActiveByteFileWrite)> = state.active.drain().collect();
        for (key, mut entry) in drained {
            state.remember_aborted(&key);
            drop(entry.file);
            entry.atomic.abort();
        }
    }
}

impl Drop for ByteExportSinkRegistry {
    fn drop(&mut self) {
        self.abort_all();
    }
}

fn sanitize_extension(extension: &str) -> Result<String, EngineError> {
    let trimmed = extension.trim().trim_start_matches('.');
    if trimmed.is_empty()
        || trimmed.len() > 16
        || !trimmed.chars().all(|ch| ch.is_ascii_alphanumeric())
    {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("invalid export file extension: {extension:?}"),
        ));
    }
    Ok(trimmed.to_ascii_lowercase())
}

pub(crate) fn prepare_delivery_stage_path(
    stage_root: &Path,
    job_id: &str,
    extension: &str,
) -> Result<PathBuf, EngineError> {
    let ext = sanitize_extension(extension)?;
    let stem = sanitize_token(job_id);
    let deliver_dir = stage_root.join(DELIVERY_STAGE_SUBDIR);
    std::fs::create_dir_all(&deliver_dir).map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("cannot create native export delivery directory: {error}"),
        )
    })?;
    let canonical_root = stage_root.canonicalize().map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("native export staging root is not accessible: {error}"),
        )
    })?;
    let canonical_deliver = deliver_dir.canonicalize().map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("native export delivery directory is not accessible: {error}"),
        )
    })?;
    if !canonical_deliver.starts_with(&canonical_root) {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "native export delivery directory escapes the app-owned staging root",
        ));
    }
    let stage_path = deliver_dir.join(format!("{stem}.{ext}"));
    let _ = std::fs::remove_file(&stage_path);
    Ok(stage_path)
}

/// Remove orphaned staged export files left behind inside `<stage_root>/deliver`
/// by an earlier crashed or interrupted export session.
pub(crate) fn sweep_stale_export_stage_files(stage_root: &Path) -> usize {
    let deliver_dir = stage_root.join(DELIVERY_STAGE_SUBDIR);
    let Ok(canonical_root) = stage_root.canonicalize() else {
        return 0;
    };
    let Ok(canonical_deliver) = deliver_dir.canonicalize() else {
        return 0;
    };
    if !canonical_deliver.starts_with(&canonical_root) {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(&canonical_deliver) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_file() || meta.file_type().is_symlink() {
            if std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

pub(crate) fn verify_delivery_stage_file(
    stage_root: &Path,
    stage_path: &Path,
) -> Result<PathBuf, EngineError> {
    let file_name = stage_path.file_name().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            "staged export path has no filename",
        )
    })?;
    let mut name_components = Path::new(file_name).components();
    if !matches!(name_components.next(), Some(Component::Normal(_)))
        || name_components.next().is_some()
    {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "staged export filename is invalid",
        ));
    }
    let deliver_dir = stage_root.join(DELIVERY_STAGE_SUBDIR);
    if !deliver_dir.exists() {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "native export delivery directory is not initialized",
        ));
    }
    let canonical_deliver = deliver_dir.canonicalize().map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("native export delivery directory is not accessible: {error}"),
        )
    })?;
    let parent = stage_path.parent().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            "staged export path has no parent directory",
        )
    })?;
    let canonical_parent = parent.canonicalize().map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("staged export parent directory is not accessible: {error}"),
        )
    })?;
    if canonical_parent != canonical_deliver {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "staged export path is outside the app-owned delivery stage directory",
        ));
    }
    let resolved = canonical_deliver.join(file_name);
    if let Ok(meta) = std::fs::symlink_metadata(&resolved) {
        if meta.file_type().is_symlink() {
            return Err(EngineError::new(
                EngineErrorCode::ExportFailed,
                "staged export path must not be a symbolic link",
            ));
        }
    }
    Ok(resolved)
}

/// Move `stage_path` to `destination_path` in `O(1)` via `std::fs::rename` when
/// both paths reside on the same volume, falling back to a kernel `std::fs::copy`
/// into an atomic sibling temporary file + `rename` + stage removal across volumes.
pub(crate) fn move_or_copy_stage_to_path(
    stage_path: &Path,
    destination_path: &Path,
    token: &str,
) -> Result<u64, String> {
    let metadata = std::fs::metadata(stage_path).map_err(|error| {
        format!(
            "staged export output {} is not readable: {error}",
            stage_path.display()
        )
    })?;
    if !metadata.is_file() {
        return Err(format!(
            "staged export output {} is not a regular file",
            stage_path.display()
        ));
    }
    let byte_length = metadata.len();
    if byte_length == 0 {
        return Err("staged export output contains zero bytes".to_owned());
    }
    if let Some(parent) = destination_path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
    {
        std::fs::create_dir_all(parent).map_err(|error| {
            format!(
                "cannot create export destination directory {}: {error}",
                parent.display()
            )
        })?;
    }
    if std::fs::rename(stage_path, destination_path).is_ok() {
        return Ok(byte_length);
    }
    let mut atomic = AtomicFileOutput::prepare(destination_path, token)?;
    let copied = std::fs::copy(stage_path, atomic.temp_path()).map_err(|error| {
        format!(
            "cannot copy staged export {} to {}: {error}",
            stage_path.display(),
            destination_path.display()
        )
    })?;
    if copied != byte_length {
        atomic.abort();
        return Err(format!(
            "cross-volume export copy truncated: expected {byte_length} bytes, copied {copied}"
        ));
    }
    let committed = atomic.commit()?;
    let _ = std::fs::remove_file(stage_path);
    Ok(committed)
}

fn sanitize_download_filename(raw: &str, fallback_ext: &str) -> (String, String) {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .chars()
        .map(|ch| {
            if ch < ' ' || matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                ch
            }
        })
        .collect::<String>();
    let trimmed = base.trim().trim_end_matches(['.', ' ']);
    let candidate = if trimmed.is_empty() {
        format!("export.{fallback_ext}")
    } else {
        trimmed.to_owned()
    };
    let path = Path::new(&candidate);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .unwrap_or(fallback_ext)
        .to_owned();
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches(['.', ' ']))
        .filter(|s| !s.is_empty())
        .unwrap_or("export")
        .to_owned();
    (stem, ext)
}

/// Deliver a staged export into `downloads_dir` under a collision-free filename
/// (`name.mp4`, `name (1).mp4`, ...), never overwriting an existing user file.
pub(crate) fn deliver_stage_to_downloads(
    downloads_dir: &Path,
    stage_path: &Path,
    suggested_filename: &str,
    token: &str,
) -> Result<(PathBuf, u64), String> {
    std::fs::create_dir_all(downloads_dir).map_err(|error| {
        format!(
            "cannot create downloads directory {}: {error}",
            downloads_dir.display()
        )
    })?;
    let fallback_ext = stage_path
        .extension()
        .and_then(|ext| ext.to_str())
        .filter(|ext| !ext.is_empty())
        .unwrap_or("mp4");
    let (stem, ext) = sanitize_download_filename(suggested_filename, fallback_ext);
    let mut reserved_path: Option<PathBuf> = None;
    for suffix in 0..10_000u32 {
        let name = if suffix == 0 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem} ({suffix}).{ext}")
        };
        let candidate = downloads_dir.join(name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(placeholder) => {
                drop(placeholder);
                reserved_path = Some(candidate);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "cannot reserve download output {}: {error}",
                    candidate.display()
                ));
            }
        }
    }
    let target = reserved_path.ok_or_else(|| {
        format!(
            "could not allocate an unused download filename for {stem}.{ext} in {}",
            downloads_dir.display()
        )
    })?;
    match move_or_copy_stage_to_path(stage_path, &target, token) {
        Ok(byte_length) => Ok((target, byte_length)),
        Err(error) => {
            let _ = std::fs::remove_file(&target);
            Err(error)
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveredExportOutput {
    pub destination: String,
    pub byte_length: u64,
}

fn plain_display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

fn allow_local_file_in_scopes(app: &AppHandle, path: &Path) {
    let _ = app.fs_scope().allow_file(path);
    let _ = app.asset_protocol_scope().allow_file(path);
}

#[tauri::command]
pub async fn export_write_file_buffer(
    request: tauri::ipc::Request<'_>,
    app: AppHandle,
    runtime: State<'_, HeadlessRuntime>,
) -> Result<u64, String> {
    let options = parse_file_write_headers(request.headers())?;
    let bytes = if options.abort {
        Vec::new()
    } else {
        decode_binary_body(request.body())?.into_owned()
    };
    let should_allow = options.is_final && !options.abort;
    let final_path = options.path.clone();
    let sinks = Arc::clone(&runtime.byte_export_sinks);
    let result = tauri::async_runtime::spawn_blocking(move || sinks.apply_step(&options, &bytes))
        .await
        .map_err(|error| format!("export write task failed: {error}"))??;
    if should_allow {
        allow_local_file_in_scopes(&app, &final_path);
    }
    Ok(result)
}

#[tauri::command]
pub fn headless_prepare_export_stage_path(
    app: AppHandle,
    runtime: State<'_, HeadlessRuntime>,
    job_id: String,
    extension: String,
) -> Result<String, EngineError> {
    let stage_root = runtime.export_host.stage_root().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::ProviderUnavailable,
            "native export staging root is not attached",
        )
    })?;
    let stage_path = prepare_delivery_stage_path(&stage_root, &job_id, &extension)?;
    allow_local_file_in_scopes(&app, &stage_path);
    Ok(plain_display_path(&stage_path))
}

#[tauri::command]
pub async fn headless_deliver_staged_export(
    app: AppHandle,
    runtime: State<'_, HeadlessRuntime>,
    stage_path: String,
    mode: String,
    destination: Option<String>,
    suggested_filename: Option<String>,
) -> Result<DeliveredExportOutput, EngineError> {
    let stage_root = runtime.export_host.stage_root().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::ProviderUnavailable,
            "native export staging root is not attached",
        )
    })?;
    let verified_stage = verify_delivery_stage_file(&stage_root, Path::new(&stage_path))?;
    let token = verified_stage
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("deliver")
        .to_owned();

    match mode.as_str() {
        "downloads" => {
            let downloads_dir = app
                .path()
                .download_dir()
                .or_else(|_| app.path().document_dir())
                .map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("cannot resolve OS downloads directory: {error}"),
                    )
                })?;
            let filename = suggested_filename
                .as_deref()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or("export.mp4")
                .to_owned();
            let (final_path, byte_length) = tauri::async_runtime::spawn_blocking(move || {
                deliver_stage_to_downloads(&downloads_dir, &verified_stage, &filename, &token)
            })
            .await
            .map_err(|error| {
                EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!("downloads export delivery task failed: {error}"),
                )
            })?
            .map_err(|error| EngineError::new(EngineErrorCode::ExportFailed, error))?;
            allow_local_file_in_scopes(&app, &final_path);
            Ok(DeliveredExportOutput {
                destination: plain_display_path(&final_path),
                byte_length,
            })
        }
        "path" => {
            let target_raw = destination
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    EngineError::new(
                        EngineErrorCode::HostMessageInvalid,
                        "destination path is required for path export delivery",
                    )
                })?;
            let final_path = PathBuf::from(target_raw);
            let move_target = final_path.clone();
            let byte_length = tauri::async_runtime::spawn_blocking(move || {
                move_or_copy_stage_to_path(&verified_stage, &move_target, &token)
            })
            .await
            .map_err(|error| {
                EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!("path export delivery task failed: {error}"),
                )
            })?
            .map_err(|error| EngineError::new(EngineErrorCode::ExportFailed, error))?;
            allow_local_file_in_scopes(&app, &final_path);
            Ok(DeliveredExportOutput {
                destination: plain_display_path(&final_path),
                byte_length,
            })
        }
        "ios-photos" => {
            let byte_length = std::fs::metadata(&verified_stage)
                .map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("staged export output is not readable: {error}"),
                    )
                })?
                .len();
            if byte_length == 0 {
                let _ = std::fs::remove_file(&verified_stage);
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    "staged export output contains zero bytes",
                ));
            }
            let registry = runtime.export_host.registry().ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    "native codec plugin registry is unavailable for Photos save",
                )
            })?;
            let plugin_id = registry
                .resolve_codec_plugin_id(None)
                .map_err(|error| EngineError::new(EngineErrorCode::ProviderUnavailable, error))?;
            let stage_display = plain_display_path(&verified_stage);
            let save_result = registry
                .invoke(
                    &plugin_id,
                    "export_save_to_photos",
                    serde_json::json!({ "path": stage_display }),
                )
                .await;
            save_result.map_err(|error| {
                EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!("iOS photo-library export save failed: {error}"),
                )
            })?;
            // Only remove the staged export after Photos commit succeeds so
            // failure can fall back to `mode: "path"` delivery cleanly.
            let _ = std::fs::remove_file(&verified_stage);
            Ok(DeliveredExportOutput {
                destination: "photos://library".to_owned(),
                byte_length,
            })
        }
        "content-uri" => {
            #[cfg(target_os = "android")]
            {
                use rimecut_android_activity_plugin::AndroidActivityExt;
                use std::io::Read;
                use std::os::fd::FromRawFd;

                let target_uri = destination
                    .as_deref()
                    .map(str::trim)
                    .filter(|uri| uri.starts_with("content://"))
                    .ok_or_else(|| {
                        EngineError::new(
                            EngineErrorCode::HostMessageInvalid,
                            "valid Android content:// URI is required for content-uri delivery",
                        )
                    })?
                    .to_owned();
                let app_for_copy = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let mut source = std::fs::File::open(&verified_stage).map_err(|error| {
                        EngineError::new(
                            EngineErrorCode::ExportFailed,
                            format!("cannot open staged export file: {error}"),
                        )
                    })?;
                    let byte_length = source
                        .metadata()
                        .map_err(|error| {
                            EngineError::new(
                                EngineErrorCode::ExportFailed,
                                format!("cannot stat staged export file: {error}"),
                            )
                        })?
                        .len();
                    if byte_length == 0 {
                        let _ = std::fs::remove_file(&verified_stage);
                        let _ = app_for_copy
                            .android_activity()
                            .complete_output_uri(&target_uri, true);
                        return Err(EngineError::new(
                            EngineErrorCode::ExportFailed,
                            "staged export output contains zero bytes",
                        ));
                    }
                    let descriptor = app_for_copy
                        .android_activity()
                        .open_output_descriptor(&target_uri)
                        .map_err(|error| {
                            EngineError::new(EngineErrorCode::ExportFailed, error.to_string())
                        })?;
                    // SAFETY: `open_output_descriptor` transfers sole ownership of the
                    // detached raw file descriptor to `File`, which closes it once on drop.
                    let mut out_file = unsafe { std::fs::File::from_raw_fd(descriptor.raw_fd) };
                    let base_offset = u64::try_from(descriptor.offset.max(0)).map_err(|_| {
                        let _ = app_for_copy
                            .android_activity()
                            .complete_output_uri(&target_uri, true);
                        EngineError::new(
                            EngineErrorCode::ExportFailed,
                            "Android output descriptor has an invalid offset",
                        )
                    })?;
                    let copy_result = (|| -> std::io::Result<u64> {
                        out_file.set_len(base_offset)?;
                        out_file.seek(SeekFrom::Start(base_offset))?;
                        let mut buf = vec![0u8; ANDROID_STAGE_COPY_CHUNK_BYTES];
                        let mut total = 0u64;
                        loop {
                            let count = source.read(&mut buf)?;
                            if count == 0 {
                                break;
                            }
                            out_file.write_all(&buf[..count])?;
                            total += count as u64;
                        }
                        out_file.flush()?;
                        Ok(total)
                    })();
                    drop(out_file);
                    drop(source);
                    match copy_result {
                        Ok(written) if written == byte_length => {
                            app_for_copy
                                .android_activity()
                                .complete_output_uri(&target_uri, false)
                                .map_err(|error| {
                                    EngineError::new(
                                        EngineErrorCode::ExportFailed,
                                        error.to_string(),
                                    )
                                })?;
                            let _ = std::fs::remove_file(&verified_stage);
                            Ok(DeliveredExportOutput {
                                destination: target_uri,
                                byte_length,
                            })
                        }
                        Ok(written) => {
                            let _ = app_for_copy
                                .android_activity()
                                .complete_output_uri(&target_uri, true);
                            Err(EngineError::new(
                                EngineErrorCode::ExportFailed,
                                format!(
                                    "Android content-uri copy truncated: expected {byte_length}, wrote {written}"
                                ),
                            ))
                        }
                        Err(error) => {
                            let _ = app_for_copy
                                .android_activity()
                                .complete_output_uri(&target_uri, true);
                            Err(EngineError::new(
                                EngineErrorCode::ExportFailed,
                                format!("Android content-uri delivery failed: {error}"),
                            ))
                        }
                    }
                })
                .await
                .map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("Android content-uri delivery task failed: {error}"),
                    )
                })?
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = destination;
                Err(EngineError::new(
                    EngineErrorCode::HostUnsupported,
                    "content-uri export delivery is only supported on Android",
                ))
            }
        }
        other => Err(EngineError::new(
            EngineErrorCode::HostMessageInvalid,
            format!("unsupported export stage delivery mode: {other:?}"),
        )),
    }
}

#[tauri::command]
pub fn headless_discard_staged_export(
    runtime: State<'_, HeadlessRuntime>,
    stage_path: String,
) -> Result<(), EngineError> {
    let stage_root = runtime.export_host.stage_root().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::ProviderUnavailable,
            "native export staging root is not attached",
        )
    })?;
    let path = Path::new(&stage_path);
    if !stage_root.join(DELIVERY_STAGE_SUBDIR).exists() {
        return Ok(());
    }
    let verified = verify_delivery_stage_file(&stage_root, path)?;
    runtime.byte_export_sinks.abort_by_final_path(&verified);
    match std::fs::remove_file(&verified) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            format!(
                "cannot discard staged export {}: {error}",
                verified.display()
            ),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::http::{HeaderMap, HeaderValue};

    fn unique_test_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "rimecut-export-output-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    #[test]
    fn sibling_temp_path_preserves_container_extension_for_native_muxers() {
        let mp4 = sibling_temp_path(Path::new("D:/Videos/clip.mp4"), "export-42").expect("mp4");
        assert_eq!(
            mp4.file_name().and_then(|n| n.to_str()),
            Some(".clip.export-42.tmp.mp4")
        );
        assert_eq!(mp4.extension().and_then(|e| e.to_str()), Some("mp4"));

        let png = sibling_temp_path(Path::new("/tmp/frame.png"), "snap:1").expect("png");
        assert_eq!(
            png.file_name().and_then(|n| n.to_str()),
            Some(".frame.snap_1.tmp.png")
        );
    }

    #[test]
    fn atomic_file_output_preserves_existing_file_on_drop_and_replaces_on_commit() {
        let dir = unique_test_dir("atomic");
        let target = dir.join("existing.mp4");
        std::fs::write(&target, b"original-bytes").expect("seed existing");

        {
            let atomic = AtomicFileOutput::prepare(&target, "job-abort").expect("prepare");
            std::fs::write(atomic.temp_path(), b"partial-corrupt").expect("write temp");
            assert_eq!(std::fs::read(&target).expect("read"), b"original-bytes");
            // Dropped without commit!
        }
        assert_eq!(
            std::fs::read(&target).expect("read after drop"),
            b"original-bytes"
        );

        let mut atomic = AtomicFileOutput::prepare(&target, "job-commit").expect("prepare");
        std::fs::write(atomic.temp_path(), b"committed-video-stream").expect("write temp");
        let temp_copy = atomic.temp_path().to_path_buf();
        let len = atomic.commit().expect("commit");
        assert_eq!(len, b"committed-video-stream".len() as u64);
        assert!(!temp_copy.exists());
        assert_eq!(
            std::fs::read(&target).expect("read after commit"),
            b"committed-video-stream"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn byte_export_sink_supports_unicode_paths_positioned_header_patches_and_abort() {
        let dir = unique_test_dir("sink");
        let target = dir.join("导出视频 测试.mp4");
        std::fs::write(&target, b"keep-on-abort").expect("seed");
        let encoded_path: String = target
            .to_string_lossy()
            .bytes()
            .flat_map(|byte| {
                if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.') {
                    vec![byte as char]
                } else {
                    format!("%{byte:02X}").chars().collect()
                }
            })
            .collect();

        let registry = ByteExportSinkRegistry::default();
        let make_headers =
            |sink_id: &str, pos: Option<u64>, is_final: bool, abort: bool| -> FileWriteHeaders {
                let mut map = HeaderMap::new();
                map.insert(
                    "x-output-path",
                    HeaderValue::from_str(&encoded_path).expect("ascii header"),
                );
                map.insert(
                    "x-output-sink-id",
                    HeaderValue::from_str(sink_id).expect("sink id"),
                );
                if let Some(pos) = pos {
                    map.insert(
                        "x-output-position",
                        HeaderValue::from_str(&pos.to_string()).expect("pos"),
                    );
                }
                map.insert(
                    "x-output-final",
                    HeaderValue::from_static(if is_final { "1" } else { "0" }),
                );
                if abort {
                    map.insert("x-output-abort", HeaderValue::from_static("1"));
                }
                parse_file_write_headers(&map).expect("parse headers")
            };

        // Aborted stream leaves pre-existing destination untouched and rejects
        // any lagging chunk targeting the already-aborted sink ID.
        registry
            .apply_step(
                &make_headers("job-web-abort", Some(0), false, false),
                b"partial",
            )
            .expect("first chunk");
        registry
            .apply_step(&make_headers("job-web-abort", None, false, true), b"")
            .expect("abort");
        assert_eq!(std::fs::read(&target).expect("intact"), b"keep-on-abort");
        assert!(registry
            .apply_step(
                &make_headers("job-web-abort", Some(7), false, false),
                b"late",
            )
            .is_err());

        // abort_by_final_path matches canonicalized / verbatim paths (e.g. Windows `\\?\`).
        registry
            .apply_step(
                &make_headers("job-web-discard", Some(0), false, false),
                b"partial",
            )
            .expect("discard chunk");
        let canonical_target = std::fs::canonicalize(&dir)
            .expect("canonical dir")
            .join(target.file_name().expect("filename"));
        registry.abort_by_final_path(&canonical_target);
        assert!(registry
            .apply_step(
                &make_headers("job-web-discard", Some(7), false, false),
                b"late",
            )
            .is_err());

        // Positioned streaming + header back-patch at offset 0 commits atomically.
        registry
            .apply_step(
                &make_headers("job-web-commit", Some(0), false, false),
                b"0000mdat",
            )
            .expect("initial");
        registry
            .apply_step(
                &make_headers("job-web-commit", Some(8), false, false),
                b"payload",
            )
            .expect("append");
        registry
            .apply_step(
                &make_headers("job-web-commit", Some(0), false, false),
                b"ftyp",
            )
            .expect("patch header");
        let committed = registry
            .apply_step(&make_headers("job-web-commit", None, true, false), b"")
            .expect("finalize");
        assert_eq!(committed, 15);
        assert_eq!(std::fs::read(&target).expect("final"), b"ftypmdatpayload");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn staged_delivery_deduplicates_downloads_and_rejects_escaped_stage_paths() {
        let dir = unique_test_dir("deliver");
        let stage_root = dir.join("pool");
        let downloads = dir.join("Downloads");
        std::fs::create_dir_all(&downloads).expect("downloads");
        std::fs::write(downloads.join("My Video.mp4"), b"user-existing").expect("existing");

        let stage1 =
            prepare_delivery_stage_path(&stage_root, "export-1", "mp4").expect("prepare 1");
        std::fs::write(&stage1, b"new-export-bytes").expect("write stage 1");
        let verified1 = verify_delivery_stage_file(&stage_root, &stage1).expect("verify 1");
        let (delivered, len) =
            deliver_stage_to_downloads(&downloads, &verified1, "My Video.mp4", "export-1")
                .expect("deliver 1");
        assert_eq!(len, 16);
        assert!(!stage1.exists(), "stage file moved without leaving copy");
        assert_eq!(
            delivered.file_name().and_then(|n| n.to_str()),
            Some("My Video (1).mp4")
        );
        assert_eq!(
            std::fs::read(downloads.join("My Video.mp4")).expect("existing untouched"),
            b"user-existing"
        );
        assert_eq!(
            std::fs::read(&delivered).expect("delivered bytes"),
            b"new-export-bytes"
        );

        let outside = dir.join("outside.mp4");
        std::fs::write(&outside, b"secret").expect("outside");
        assert!(verify_delivery_stage_file(&stage_root, &outside).is_err());
        assert!(outside.exists());

        let orphan1 = prepare_delivery_stage_path(&stage_root, "orphan-1", "mp4").expect("orphan1");
        let orphan2 = sibling_temp_path(&orphan1, "orphan-tmp").expect("orphan2");
        std::fs::write(&orphan1, b"stale-1").expect("write orphan1");
        std::fs::write(&orphan2, b"stale-2").expect("write orphan2");
        assert_eq!(sweep_stale_export_stage_files(&stage_root), 2);
        assert!(!orphan1.exists());
        assert!(!orphan2.exists());
        assert!(outside.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
