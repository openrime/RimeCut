mod ftp;
mod http_webdav;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_fs::FsExt;

use crate::rendering::commands::persistent_data_dir;

pub const MAX_NETWORK_FILE_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const NETWORK_SOURCES_FILENAME: &str = "network_sources.json";

static UNIQUE_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct NetworkSourceState {
    config_lock: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NetworkProtocol {
    Ftp,
    Http,
    Webdav,
}

impl NetworkProtocol {
    pub fn default_port(self, use_tls: bool) -> u16 {
        match self {
            Self::Ftp => 21,
            Self::Http | Self::Webdav => {
                if use_tls {
                    443
                } else {
                    80
                }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredNetworkSource {
    pub id: String,
    pub name: String,
    pub protocol: NetworkProtocol,
    pub host: String,
    pub port: u16,
    pub use_tls: bool,
    pub base_path: String,
    pub username: String,
    #[serde(default)]
    pub password: String,
}

impl StoredNetworkSource {
    pub fn to_summary(&self) -> NetworkSourceSummary {
        NetworkSourceSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            protocol: self.protocol,
            host: self.host.clone(),
            port: self.port,
            use_tls: self.use_tls,
            base_path: self.base_path.clone(),
            username: self.username.clone(),
            has_password: !self.password.is_empty(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSourceSummary {
    pub id: String,
    pub name: String,
    pub protocol: NetworkProtocol,
    pub host: String,
    pub port: u16,
    pub use_tls: bool,
    pub base_path: String,
    pub username: String,
    pub has_password: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveNetworkSourceInput {
    pub id: Option<String>,
    pub name: String,
    pub protocol: NetworkProtocol,
    pub host: String,
    pub port: Option<u16>,
    pub use_tls: bool,
    pub base_path: String,
    pub username: String,
    pub password: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectNetworkDownloadInput {
    pub protocol: NetworkProtocol,
    pub host: String,
    pub port: Option<u16>,
    pub use_tls: bool,
    pub remote_path: String,
    pub username: String,
    pub password: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkRemoteEntry {
    pub name: String,
    pub remote_path: String,
    pub is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<i64>,
}

pub(crate) fn is_streaming_manifest_name(name_or_path: &str) -> bool {
    let base = name_or_path
        .split(['?', '#'])
        .next()
        .unwrap_or(name_or_path)
        .trim()
        .to_ascii_lowercase();
    matches!(
        base.rsplit_once('.').map(|(_, ext)| ext),
        Some("m3u8" | "m3u" | "mpd" | "pls" | "asx" | "xspf" | "sdp")
    )
}

pub(crate) fn is_streaming_content_type(content_type: &str) -> bool {
    let media_type = content_type
        .split(';')
        .next()
        .unwrap_or(content_type)
        .trim()
        .to_ascii_lowercase();
    matches!(
        media_type.as_str(),
        "application/vnd.apple.mpegurl"
            | "application/x-mpegurl"
            | "audio/mpegurl"
            | "audio/x-mpegurl"
            | "application/dash+xml"
            | "text/event-stream"
    )
}

pub(crate) fn normalize_remote_path(raw: &str) -> Result<String, String> {
    if raw.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
        return Err("Remote path contains invalid control characters".into());
    }
    let replaced = raw.trim().replace('\\', "/");
    if replaced.is_empty() || replaced == "/" {
        return Ok("/".to_owned());
    }
    let mut segments = Vec::new();
    for segment in replaced.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err("Remote path cannot contain '..' parent traversal segments".into());
        }
        segments.push(segment);
    }
    if segments.is_empty() {
        Ok("/".to_owned())
    } else {
        Ok(format!("/{}", segments.join("/")))
    }
}

pub(crate) fn join_remote_child_path(dir_path: &str, child_name: &str) -> String {
    let clean_dir = dir_path.trim_end_matches('/');
    let clean_child = child_name.trim_matches('/');
    if clean_dir.is_empty() {
        format!("/{clean_child}")
    } else {
        format!("{clean_dir}/{clean_child}")
    }
}

pub(crate) fn ensure_within_base_path(base_path: &str, requested: &str) -> Result<String, String> {
    let norm_base = normalize_remote_path(base_path)?;
    let norm_req = normalize_remote_path(requested)?;
    if norm_base == "/" || norm_req == norm_base {
        return Ok(norm_req);
    }
    let prefix = format!("{norm_base}/");
    if norm_req.starts_with(&prefix) {
        Ok(norm_req)
    } else {
        Err(format!(
            "Requested remote path \"{norm_req}\" is outside configured base path \"{norm_base}\""
        ))
    }
}

pub(crate) fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'%' && idx + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[idx + 1]), hex_nibble(bytes[idx + 2])) {
                out.push((hi << 4) | lo);
                idx += 3;
                continue;
            }
        }
        out.push(bytes[idx]);
        idx += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub(crate) fn parse_compact_utc_timestamp_ms(compact: &str) -> Option<i64> {
    // RFC 3659 modify fact: YYYYMMDDHHMMSS[.sss]
    let digits = compact.split('.').next()?;
    if digits.len() < 14 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let year: i32 = digits[0..4].parse().ok()?;
    let month: u32 = digits[4..6].parse().ok()?;
    let day: u32 = digits[6..8].parse().ok()?;
    let hour: u32 = digits[8..10].parse().ok()?;
    let minute: u32 = digits[10..12].parse().ok()?;
    let second: u32 = digits[12..14].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let secs = days
        .checked_mul(86_400)?
        .checked_add(i64::from(hour) * 3_600 + i64::from(minute) * 60 + i64::from(second))?;
    secs.checked_mul(1_000)
}

fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn next_unique_token() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = UNIQUE_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{millis:x}-{seq:x}")
}

fn sanitize_media_filename(leaf: &str) -> String {
    let decoded = percent_decode_utf8(leaf);
    let mut sanitized = String::with_capacity(decoded.len());
    for ch in decoded.chars() {
        if ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            sanitized.push('_');
        } else {
            sanitized.push(ch);
        }
    }
    let trimmed = sanitized.trim().trim_matches('.');
    if trimmed.is_empty() {
        "network_media".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub(crate) fn build_staged_media_destination(
    dest_dir: &Path,
    remote_leaf: &str,
) -> (PathBuf, PathBuf) {
    let safe_name = sanitize_media_filename(remote_leaf);
    let token = next_unique_token();
    let final_path = dest_dir.join(format!("net_{token}_{safe_name}"));
    let part_path = dest_dir.join(format!("net_{token}_{safe_name}.part"));
    (final_path, part_path)
}

fn config_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join(NETWORK_SOURCES_FILENAME)
}

fn read_stored_sources(data_dir: &Path) -> Result<Vec<StoredNetworkSource>, String> {
    let path = config_file_path(data_dir);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = std::fs::read(&path)
        .map_err(|error| format!("Read network sources configuration: {error}"))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| format!("Parse network sources configuration: {error}"))
}

fn write_stored_sources(data_dir: &Path, sources: &[StoredNetworkSource]) -> Result<(), String> {
    std::fs::create_dir_all(data_dir)
        .map_err(|error| format!("Create app data directory: {error}"))?;
    let path = config_file_path(data_dir);
    let temp_path = data_dir.join(format!(
        "{NETWORK_SOURCES_FILENAME}.{}.tmp",
        next_unique_token()
    ));
    let json = serde_json::to_vec_pretty(sources)
        .map_err(|error| format!("Serialize network sources configuration: {error}"))?;
    std::fs::write(&temp_path, json)
        .map_err(|error| format!("Write temporary network sources configuration: {error}"))?;
    std::fs::rename(&temp_path, &path).map_err(|error| {
        let _ = std::fs::remove_file(&temp_path);
        format!("Commit network sources configuration: {error}")
    })
}

fn build_validated_source(
    input: SaveNetworkSourceInput,
    existing: Option<&StoredNetworkSource>,
) -> Result<StoredNetworkSource, String> {
    let host = input
        .host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_owned();
    if host.is_empty() {
        return Err("Network host cannot be empty".into());
    }
    if host
        .bytes()
        .any(|b| b.is_ascii_control() || matches!(b, b'/' | b'\\' | b'?' | b'#' | b'@'))
    {
        return Err(
            "Network host must be a hostname or IP address without URL scheme or path".into(),
        );
    }
    if input.protocol == NetworkProtocol::Ftp && input.use_tls {
        return Err("FTP uses plain TCP; select HTTP(S) or WebDAV for TLS connections".into());
    }
    let port = input
        .port
        .unwrap_or_else(|| input.protocol.default_port(input.use_tls));
    if port == 0 {
        return Err("Network port must be between 1 and 65535".into());
    }
    let base_path = normalize_remote_path(&input.base_path)?;
    if is_streaming_manifest_name(&base_path) {
        return Err("Streaming playlists/manifests (.m3u8, .mpd) are not supported".into());
    }

    let password = match input.password {
        Some(pw) => pw,
        None => existing.map(|s| s.password.clone()).unwrap_or_default(),
    };
    let id = existing
        .map(|s| s.id.clone())
        .or_else(|| input.id.filter(|v| !v.trim().is_empty()))
        .unwrap_or_else(|| format!("netsrc-{}", next_unique_token()));
    let trimmed_name = input.name.trim();
    let name = if trimmed_name.is_empty() {
        default_source_name(input.protocol, input.use_tls, &host, port, &base_path)
    } else {
        trimmed_name.to_owned()
    };

    Ok(StoredNetworkSource {
        id,
        name,
        protocol: input.protocol,
        host,
        port,
        use_tls: input.use_tls,
        base_path,
        username: input.username.trim().to_owned(),
        password,
    })
}

fn default_source_name(
    protocol: NetworkProtocol,
    use_tls: bool,
    host: &str,
    port: u16,
    base_path: &str,
) -> String {
    let scheme = match (protocol, use_tls) {
        (NetworkProtocol::Ftp, _) => "ftp",
        (NetworkProtocol::Http, false) => "http",
        (NetworkProtocol::Http, true) => "https",
        (NetworkProtocol::Webdav, false) => "webdav",
        (NetworkProtocol::Webdav, true) => "webdavs",
    };
    let port_part = if port == protocol.default_port(use_tls) {
        String::new()
    } else {
        format!(":{port}")
    };
    let path_part = if base_path == "/" { "" } else { base_path };
    format!("{scheme}://{host}{port_part}{path_part}")
}

pub(crate) async fn list_remote_directory_for_source(
    source: &StoredNetworkSource,
    remote_path: Option<&str>,
) -> Result<Vec<NetworkRemoteEntry>, String> {
    let target = match remote_path {
        Some(path) if !path.trim().is_empty() => ensure_within_base_path(&source.base_path, path)?,
        _ => source.base_path.clone(),
    };
    let mut entries = match source.protocol {
        NetworkProtocol::Ftp => ftp::list_ftp_directory(source, &target).await?,
        NetworkProtocol::Http => http_webdav::list_http_directory(source, &target).await?,
        NetworkProtocol::Webdav => http_webdav::list_webdav_directory(source, &target).await?,
    };
    entries.sort_by(|left, right| {
        right
            .is_dir
            .cmp(&left.is_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    Ok(entries)
}

pub(crate) async fn download_remote_file_for_source(
    source: &StoredNetworkSource,
    remote_path: &str,
    dest_dir: &Path,
) -> Result<PathBuf, String> {
    let validated_path = ensure_within_base_path(&source.base_path, remote_path)?;
    if is_streaming_manifest_name(&validated_path) {
        return Err("Streaming playlists/manifests are not supported".into());
    }
    match source.protocol {
        NetworkProtocol::Ftp => ftp::download_ftp_file(source, &validated_path, dest_dir).await,
        NetworkProtocol::Http | NetworkProtocol::Webdav => {
            http_webdav::download_http_or_webdav_file(source, &validated_path, dest_dir).await
        }
    }
}

fn authorize_downloaded_media(app: &AppHandle, path: &Path) -> Result<String, String> {
    if let Some(auth) = app.try_state::<crate::authorized_paths::AuthorizedPathRegistry>() {
        let authorized = auth.grant_read(Some(app), path, true)?;
        return Ok(crate::authorized_paths::plain_display_path(&authorized));
    }
    app.fs_scope()
        .allow_file(path)
        .map_err(|error| error.to_string())?;
    app.asset_protocol_scope()
        .allow_file(path)
        .map_err(|error| error.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn network_source_list_configs(
    app: AppHandle,
    state: State<'_, NetworkSourceState>,
) -> Result<Vec<NetworkSourceSummary>, String> {
    let _guard = state.config_lock.lock().await;
    let data_dir = persistent_data_dir(&app)?;
    let sources = read_stored_sources(&data_dir)?;
    Ok(sources
        .iter()
        .map(StoredNetworkSource::to_summary)
        .collect())
}

#[tauri::command]
pub async fn network_source_save_config(
    app: AppHandle,
    state: State<'_, NetworkSourceState>,
    input: SaveNetworkSourceInput,
) -> Result<NetworkSourceSummary, String> {
    let _guard = state.config_lock.lock().await;
    let data_dir = persistent_data_dir(&app)?;
    let mut sources = read_stored_sources(&data_dir)?;
    let existing_index = input
        .id
        .as_deref()
        .and_then(|id| sources.iter().position(|entry| entry.id == id));
    let validated = build_validated_source(input, existing_index.and_then(|idx| sources.get(idx)))?;
    let summary = validated.to_summary();
    if let Some(idx) = existing_index {
        sources[idx] = validated;
    } else {
        sources.push(validated);
    }
    write_stored_sources(&data_dir, &sources)?;
    Ok(summary)
}

#[tauri::command]
pub async fn network_source_remove_config(
    app: AppHandle,
    state: State<'_, NetworkSourceState>,
    source_id: String,
) -> Result<(), String> {
    let _guard = state.config_lock.lock().await;
    let data_dir = persistent_data_dir(&app)?;
    let mut sources = read_stored_sources(&data_dir)?;
    let before = sources.len();
    sources.retain(|entry| entry.id != source_id);
    if sources.len() != before {
        write_stored_sources(&data_dir, &sources)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn network_source_test_connection(
    app: AppHandle,
    state: State<'_, NetworkSourceState>,
    input: SaveNetworkSourceInput,
) -> Result<Vec<NetworkRemoteEntry>, String> {
    let temp_source = {
        let _guard = state.config_lock.lock().await;
        let data_dir = persistent_data_dir(&app)?;
        let sources = read_stored_sources(&data_dir)?;
        let existing = input
            .id
            .as_deref()
            .and_then(|id| sources.iter().find(|entry| entry.id == id));
        build_validated_source(input, existing)?
    };
    list_remote_directory_for_source(&temp_source, None).await
}

#[tauri::command]
pub async fn network_source_list_dir(
    app: AppHandle,
    state: State<'_, NetworkSourceState>,
    source_id: String,
    remote_path: Option<String>,
) -> Result<Vec<NetworkRemoteEntry>, String> {
    let source = {
        let _guard = state.config_lock.lock().await;
        let data_dir = persistent_data_dir(&app)?;
        read_stored_sources(&data_dir)?
            .into_iter()
            .find(|entry| entry.id == source_id)
            .ok_or_else(|| format!("Network source \"{source_id}\" was not found"))?
    };
    list_remote_directory_for_source(&source, remote_path.as_deref()).await
}

#[tauri::command]
pub async fn network_source_download_file(
    app: AppHandle,
    state: State<'_, NetworkSourceState>,
    source_id: String,
    remote_path: String,
) -> Result<String, String> {
    let (source, media_dir) = {
        let _guard = state.config_lock.lock().await;
        let data_dir = persistent_data_dir(&app)?;
        let found = read_stored_sources(&data_dir)?
            .into_iter()
            .find(|entry| entry.id == source_id)
            .ok_or_else(|| format!("Network source \"{source_id}\" was not found"))?;
        (found, data_dir.join("media"))
    };
    let downloaded = download_remote_file_for_source(&source, &remote_path, &media_dir).await?;
    authorize_downloaded_media(&app, &downloaded)
}

#[tauri::command]
pub async fn network_source_download_direct(
    app: AppHandle,
    input: DirectNetworkDownloadInput,
) -> Result<String, String> {
    let data_dir = persistent_data_dir(&app)?;
    let media_dir = data_dir.join("media");
    let normalized_path = normalize_remote_path(&input.remote_path)?;
    let temp_source = build_validated_source(
        SaveNetworkSourceInput {
            id: None,
            name: "direct".to_owned(),
            protocol: input.protocol,
            host: input.host,
            port: input.port,
            use_tls: input.use_tls,
            base_path: normalized_path.clone(),
            username: input.username,
            password: input.password,
        },
        None,
    )?;
    let downloaded =
        download_remote_file_for_source(&temp_source, &normalized_path, &media_dir).await?;
    authorize_downloaded_media(&app, &downloaded)
}

#[cfg(test)]
mod tests;
