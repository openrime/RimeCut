//! Host-owned filesystem authorization registry for Tauri commands.
//!
//! Renderer IPC requests must never self-authorize arbitrary filesystem paths
//! into `fs_scope` or `asset_protocol_scope`. Instead, paths enter this
//! registry exclusively from trusted host boundaries:
//! - Native OS open/save file dialogs (`dialog_pick_save_path`, or
//!   `tauri-plugin-dialog` `open()` grants promoted on first verified read)
//! - App-owned storage subtrees (`<data_dir>/media`, `<data_dir>/pool`,
//!   `<cache_dir>/telemetry-v1`)
//! - Host-staged export delivery files (`<stage_root>/deliver/*`)
//! - Scoped RimeCut temporary files (`$TEMP/rimecut_media_*`, `$TEMP/export_*`)
//! - Host-owned native confirmation dialogs (`media_authorize_project_paths`)
//! - E2E WebDriver fixtures when `RIMECUT_E2E_WEBDRIVER=1`
//!
//! Read and write grants are strictly separated: a path authorized for reading
//! (for example, an imported media clip) cannot be overwritten by export write
//! commands unless the user explicitly selected it via a native save dialog or
//! it is a host-prepared staging path.

use std::collections::{HashSet, VecDeque};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State, Window};
use tauri_plugin_dialog::{DialogExt, FilePath, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_fs::FsExt;

const PERSISTED_STORE_FILENAME: &str = "authorized-media-paths.json";
const MAX_PERSISTED_READ_PATHS: usize = 4096;
const MAX_PROJECT_AUTHORIZE_BATCH: usize = 512;
const RIMECUT_TEMP_MEDIA_PREFIX: &str = "rimecut_media_";
const RIMECUT_TEMP_EXPORT_PREFIX: &str = "export_";

static PERSIST_TMP_NONCE: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct PathKey(String);

impl PathKey {
    pub(crate) fn from_normalized(path: &Path) -> Self {
        let plain = plain_display_path(path);
        #[cfg(windows)]
        {
            Self(plain.replace('/', "\\").to_ascii_lowercase())
        }
        #[cfg(not(windows))]
        {
            Self(plain)
        }
    }
}

pub(crate) fn plain_display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

fn validate_basic_absolute_path(raw: &Path) -> Result<(), String> {
    let raw_str = raw.to_string_lossy();
    if raw_str.trim().is_empty() {
        return Err("path must not be empty".to_owned());
    }
    if raw_str.contains('\0') {
        return Err("path must not contain NUL bytes".to_owned());
    }
    if !raw.is_absolute() {
        return Err("path must be absolute".to_owned());
    }
    if raw
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("path must not contain parent-directory traversal".to_owned());
    }
    Ok(())
}

/// Normalize an absolute filesystem path, rejecting empty strings, NUL bytes,
/// relative paths, and `..` traversal components. Existing paths (or the
/// deepest existing ancestor of a new write target) are canonicalized so
/// symlink escapes cannot bypass containment checks.
pub(crate) fn normalize_absolute_path(raw: &Path) -> Result<PathBuf, String> {
    validate_basic_absolute_path(raw)?;

    if let Ok(canonical) = std::fs::canonicalize(raw) {
        return Ok(PathBuf::from(plain_display_path(&canonical)));
    }

    // Target may not exist yet (e.g., save dialog destination or offline media).
    // Canonicalize the deepest existing ancestor and re-attach clean tail
    // components without allowing `..`.
    let mut tail = Vec::new();
    let mut cursor = raw;
    while let Some(name) = cursor.file_name() {
        tail.push(name.to_os_string());
        let Some(parent) = cursor.parent() else {
            break;
        };
        if parent.exists() {
            if let Ok(canonical_parent) = std::fs::canonicalize(parent) {
                let mut resolved = PathBuf::from(plain_display_path(&canonical_parent));
                for segment in tail.into_iter().rev() {
                    resolved.push(segment);
                }
                return Ok(resolved);
            }
            break;
        }
        cursor = parent;
    }

    Ok(PathBuf::from(plain_display_path(raw)))
}

fn path_is_within_dir(candidate: &Path, dir: &Path) -> bool {
    let candidate_key = PathKey::from_normalized(candidate);
    let dir_key = PathKey::from_normalized(dir);
    if candidate_key == dir_key {
        return false;
    }
    let prefix = if dir_key.0.ends_with(['/', '\\']) {
        dir_key.0
    } else {
        #[cfg(windows)]
        {
            format!("{}\\", dir_key.0)
        }
        #[cfg(not(windows))]
        {
            format!("{}/", dir_key.0)
        }
    };
    candidate_key.0.starts_with(&prefix)
}

fn is_direct_child_with_prefix(candidate: &Path, dir: &Path, prefix: &str) -> bool {
    let Some(parent) = candidate.parent() else {
        return false;
    };
    if PathKey::from_normalized(parent) != PathKey::from_normalized(dir) {
        return false;
    }
    let Some(file_name) = candidate.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if !file_name.starts_with(prefix) || file_name.len() <= prefix.len() {
        return false;
    }
    // Reject symlinks at the leaf so a symlink inside $TEMP cannot redirect
    // reads or writes to an arbitrary host file.
    if let Ok(meta) = std::fs::symlink_metadata(candidate) {
        if meta.file_type().is_symlink() {
            return false;
        }
    }
    true
}

fn is_direct_non_symlink_child(candidate: &Path, dir: &Path) -> bool {
    let Some(parent) = candidate.parent() else {
        return false;
    };
    if PathKey::from_normalized(parent) != PathKey::from_normalized(dir) {
        return false;
    }
    let Some(file_name) = candidate.file_name() else {
        return false;
    };
    let mut components = Path::new(file_name).components();
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return false;
    }
    if let Ok(meta) = std::fs::symlink_metadata(candidate) {
        if meta.file_type().is_symlink() {
            return false;
        }
    }
    true
}

/// Classification of a candidate source passed to `media_persist_file`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PersistSourceKind {
    /// Direct non-symlink RimeCut staging file inside `$TEMP` (`rimecut_media_*`).
    /// Safe to persist directly into app media storage.
    ManagedTemp(PathBuf),
    /// Any other regular file inside `$TEMP` (or inside an iOS `-Inbox` folder on
    /// iOS only). Callers MUST verify `AuthorizedPathRegistry::require_read` before
    /// copying so unpicked third-party temp files or desktop `*-Inbox` directories
    /// can never be exfiltrated.
    ScopedTempOrInbox(PathBuf),
    /// Permanent non-temporary location; `media_persist_file` validates read access
    /// and returns the original path without copying.
    Permanent,
}

/// Classify whether `source` is a RimeCut-managed temporary staging file, a
/// picker-scoped temporary/iOS-Inbox file, or a permanent file. Canonicalizes
/// before checking so `/tmp/../etc/passwd` or symlink escapes are rejected.
pub(crate) fn classify_persist_source(
    source: &Path,
    temp_dir: &Path,
) -> Result<PersistSourceKind, String> {
    let raw_str = source.to_string_lossy();
    if raw_str.trim().is_empty() || raw_str.contains('\0') {
        return Err("invalid source path".to_owned());
    }
    if !source.is_absolute() {
        return Err("source path must be absolute".to_owned());
    }
    if source
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("source path must not contain parent-directory traversal".to_owned());
    }

    let Ok(canonical) = std::fs::canonicalize(source) else {
        return Ok(PersistSourceKind::Permanent);
    };
    let canonical = PathBuf::from(plain_display_path(&canonical));
    let canonical_temp = normalize_absolute_path(temp_dir)
        .unwrap_or_else(|_| PathBuf::from(plain_display_path(temp_dir)));

    let in_temp = path_is_within_dir(&canonical, &canonical_temp);
    #[cfg(target_os = "ios")]
    let in_inbox = canonical.parent().is_some_and(|parent| {
        parent.components().any(|component| match component {
            Component::Normal(name) => name
                .to_str()
                .is_some_and(|segment| segment.ends_with("-Inbox")),
            _ => false,
        })
    });
    #[cfg(not(target_os = "ios"))]
    let in_inbox = false;

    if !in_temp && !in_inbox {
        return Ok(PersistSourceKind::Permanent);
    }

    let meta =
        std::fs::metadata(&canonical).map_err(|error| format!("stat persist source: {error}"))?;
    if !meta.is_file() {
        return Err("persist source must be a regular file".to_owned());
    }

    if in_temp
        && !std::fs::symlink_metadata(source)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        && is_direct_child_with_prefix(&canonical, &canonical_temp, RIMECUT_TEMP_MEDIA_PREFIX)
    {
        return Ok(PersistSourceKind::ManagedTemp(canonical));
    }

    Ok(PersistSourceKind::ScopedTempOrInbox(canonical))
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedAuthorizedPaths {
    version: u32,
    read_paths: Vec<String>,
}

struct AuthorizedPathState {
    read_paths: HashSet<PathKey>,
    write_paths: HashSet<PathKey>,
    persisted_read_keys: HashSet<PathKey>,
    persisted_read_paths: VecDeque<(PathKey, String)>,
    data_dir: Option<PathBuf>,
    app_owned_read_dirs: Vec<PathBuf>,
    stage_deliver_dir: Option<PathBuf>,
    temp_dir: PathBuf,
    e2e_fixtures_dir: Option<PathBuf>,
    persistence_path: Option<PathBuf>,
}

#[derive(Clone)]
pub struct AuthorizedPathRegistry {
    inner: Arc<Mutex<AuthorizedPathState>>,
}

impl Default for AuthorizedPathRegistry {
    fn default() -> Self {
        let temp_dir = std::env::temp_dir();
        let temp_dir = normalize_absolute_path(&temp_dir)
            .unwrap_or_else(|_| PathBuf::from(plain_display_path(&temp_dir)));
        Self {
            inner: Arc::new(Mutex::new(AuthorizedPathState {
                read_paths: HashSet::new(),
                write_paths: HashSet::new(),
                persisted_read_keys: HashSet::new(),
                persisted_read_paths: VecDeque::new(),
                data_dir: None,
                app_owned_read_dirs: Vec::new(),
                stage_deliver_dir: None,
                temp_dir,
                e2e_fixtures_dir: None,
                persistence_path: None,
            })),
        }
    }
}

impl AuthorizedPathRegistry {
    pub fn configure(
        &self,
        data_dir: PathBuf,
        cache_dir: Option<PathBuf>,
        stage_root: PathBuf,
        e2e_fixtures_dir: Option<PathBuf>,
    ) -> Vec<PathBuf> {
        let normalize_dir = |dir: PathBuf| {
            normalize_absolute_path(&dir)
                .unwrap_or_else(|_| PathBuf::from(plain_display_path(&dir)))
        };

        let norm_data = normalize_dir(data_dir);
        let norm_stage = normalize_dir(stage_root);
        let deliver_dir = norm_stage.join("deliver");
        let mut read_dirs = vec![
            norm_data.join("media"),
            norm_stage.clone(),
            deliver_dir.clone(),
        ];
        if let Some(cache) = cache_dir {
            let norm_cache = normalize_dir(cache);
            read_dirs.push(norm_cache.join("telemetry-v1"));
        }
        let norm_fixtures = e2e_fixtures_dir.map(normalize_dir);
        let persistence_path = norm_data.join(PERSISTED_STORE_FILENAME);

        let mut loaded_paths = Vec::new();
        let mut state = self.inner.lock();
        state.data_dir = Some(norm_data);
        state.app_owned_read_dirs = read_dirs;
        state.stage_deliver_dir = Some(deliver_dir);
        state.e2e_fixtures_dir = norm_fixtures;
        state.persistence_path = Some(persistence_path.clone());

        if let Ok(bytes) = std::fs::read(&persistence_path) {
            if let Ok(stored) = serde_json::from_slice::<PersistedAuthorizedPaths>(&bytes) {
                for raw in stored.read_paths.into_iter().take(MAX_PERSISTED_READ_PATHS) {
                    if let Ok(normalized) = normalize_absolute_path(Path::new(&raw)) {
                        let key = PathKey::from_normalized(&normalized);
                        state.read_paths.insert(key.clone());
                        if state.persisted_read_keys.insert(key.clone()) {
                            let display = plain_display_path(&normalized);
                            state.persisted_read_paths.push_back((key, display));
                            loaded_paths.push(normalized);
                        }
                    }
                }
            }
        }

        loaded_paths
    }

    pub fn restore_scopes<R: Runtime>(&self, app: &AppHandle<R>, paths: &[PathBuf]) {
        for path in paths {
            let _ = app.fs_scope().allow_file(path);
            let _ = app.asset_protocol_scope().allow_file(path);
        }
    }

    fn persist_snapshot(persistence_path: &Path, read_paths: Vec<String>) {
        if let Some(parent) = persistence_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let payload = PersistedAuthorizedPaths {
            version: 1,
            read_paths,
        };
        let Ok(bytes) = serde_json::to_vec(&payload) else {
            return;
        };
        let nonce = PERSIST_TMP_NONCE.fetch_add(1, Ordering::Relaxed);
        let tmp =
            persistence_path.with_extension(format!("{}.{nonce}.json.tmp", std::process::id()));
        let write_ok = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .and_then(|mut file| {
                file.write_all(&bytes)?;
                file.sync_all()
            })
            .is_ok();
        if !write_ok {
            let _ = std::fs::remove_file(&tmp);
            return;
        }
        if std::fs::rename(&tmp, persistence_path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }

    pub fn grant_read<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        path: &Path,
        persist: bool,
    ) -> Result<PathBuf, String> {
        let normalized = normalize_absolute_path(path)?;
        let key = PathKey::from_normalized(&normalized);
        let persist_job = {
            let mut state = self.inner.lock();
            state.read_paths.insert(key.clone());
            if persist && state.persisted_read_keys.insert(key.clone()) {
                let display = plain_display_path(&normalized);
                state.persisted_read_paths.push_back((key, display));
                while state.persisted_read_paths.len() > MAX_PERSISTED_READ_PATHS {
                    if let Some((evicted_key, _)) = state.persisted_read_paths.pop_front() {
                        state.persisted_read_keys.remove(&evicted_key);
                    }
                }
                state.persistence_path.clone().map(|dest| {
                    let snapshot = state
                        .persisted_read_paths
                        .iter()
                        .map(|(_, text)| text.clone())
                        .collect::<Vec<_>>();
                    (dest, snapshot)
                })
            } else {
                None
            }
        };
        if let Some((dest, snapshot)) = persist_job {
            Self::persist_snapshot(&dest, snapshot);
        }
        if let Some(app) = app {
            let _ = app.fs_scope().allow_file(&normalized);
            let _ = app.asset_protocol_scope().allow_file(&normalized);
        }
        Ok(normalized)
    }

    pub fn grant_write<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        path: &Path,
    ) -> Result<PathBuf, String> {
        let normalized = normalize_absolute_path(path)?;
        let key = PathKey::from_normalized(&normalized);
        {
            let mut state = self.inner.lock();
            state.write_paths.insert(key.clone());
            // Export outputs may legitimately be inspected or read back by the
            // same app session (e.g., `media_source_size` / `toBlob()`).
            state.read_paths.insert(key);
        }
        if let Some(app) = app {
            let _ = app.fs_scope().allow_file(&normalized);
            let _ = app.asset_protocol_scope().allow_file(&normalized);
        }
        Ok(normalized)
    }

    fn is_read_authorized_locked(state: &AuthorizedPathState, normalized: &Path) -> bool {
        let key = PathKey::from_normalized(normalized);
        if state.read_paths.contains(&key) || state.write_paths.contains(&key) {
            return true;
        }
        if state
            .app_owned_read_dirs
            .iter()
            .any(|dir| path_is_within_dir(normalized, dir))
        {
            return true;
        }
        if is_direct_child_with_prefix(normalized, &state.temp_dir, RIMECUT_TEMP_MEDIA_PREFIX)
            || is_direct_child_with_prefix(normalized, &state.temp_dir, RIMECUT_TEMP_EXPORT_PREFIX)
        {
            return true;
        }
        if let Some(ref fixtures) = state.e2e_fixtures_dir {
            if path_is_within_dir(normalized, fixtures) {
                return true;
            }
        }
        false
    }

    fn is_write_authorized_locked(state: &AuthorizedPathState, normalized: &Path) -> bool {
        // Reject writing through an existing symlink at the target path.
        if let Ok(meta) = std::fs::symlink_metadata(normalized) {
            if meta.file_type().is_symlink() {
                return false;
            }
        }
        let key = PathKey::from_normalized(normalized);
        if state.write_paths.contains(&key) {
            return true;
        }
        if let Some(ref deliver_dir) = state.stage_deliver_dir {
            if is_direct_non_symlink_child(normalized, deliver_dir) {
                return true;
            }
        }
        if is_direct_child_with_prefix(normalized, &state.temp_dir, RIMECUT_TEMP_EXPORT_PREFIX) {
            return true;
        }
        false
    }

    fn is_sensitive_app_data_file(state: &AuthorizedPathState, normalized: &Path) -> bool {
        let Some(ref data_dir) = state.data_dir else {
            return false;
        };
        if !path_is_within_dir(normalized, data_dir) {
            return false;
        }
        !state
            .app_owned_read_dirs
            .iter()
            .any(|dir| path_is_within_dir(normalized, dir))
    }

    pub fn is_sensitive_app_data_path(&self, raw: &Path) -> bool {
        let Ok(normalized) = normalize_absolute_path(raw) else {
            return false;
        };
        let state = self.inner.lock();
        Self::is_sensitive_app_data_file(&state, &normalized)
    }

    /// Check read authorization without an `AppHandle` (used by background
    /// headless rendering paths and unit tests).
    pub fn require_read_registered(&self, raw: &Path) -> Result<PathBuf, String> {
        validate_basic_absolute_path(raw)?;
        let raw_key = PathKey::from_normalized(raw);
        {
            let state = self.inner.lock();
            if state.read_paths.contains(&raw_key) || state.write_paths.contains(&raw_key) {
                return Ok(PathBuf::from(plain_display_path(raw)));
            }
        }
        let normalized = normalize_absolute_path(raw)?;
        let state = self.inner.lock();
        if Self::is_read_authorized_locked(&state, &normalized) {
            Ok(normalized)
        } else {
            Err("access denied: path is not authorized for reading".to_owned())
        }
    }

    /// Verify that `raw` is authorized for reading by the host.
    ///
    /// Hot-path reads (`media_read_range`, `media_read_ranges`, playback/seek)
    /// short-circuit in memory with zero filesystem syscalls when `raw` already
    /// matches a canonicalized grant in `read_paths` or `write_paths`.
    ///
    /// Paths granted by Tauri's native OS file dialog plugin (`open()`) appear
    /// in `app.fs_scope()` even before our first media command runs. Since
    /// `capabilities/default.json` does not grant ambient recursive `$TEMP` or
    /// `$APPDATA` read access, any non-sensitive path permitted in `app.fs_scope()`
    /// came from an explicit OS picker or host grant and is promoted into
    /// persisted `read_paths` so saved projects reopen seamlessly.
    pub fn require_read<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        raw: &Path,
    ) -> Result<PathBuf, String> {
        validate_basic_absolute_path(raw)?;
        let raw_key = PathKey::from_normalized(raw);
        {
            let state = self.inner.lock();
            if state.read_paths.contains(&raw_key) || state.write_paths.contains(&raw_key) {
                return Ok(PathBuf::from(plain_display_path(raw)));
            }
        }

        let normalized = normalize_absolute_path(raw)?;
        let should_check_fs_scope = {
            let state = self.inner.lock();
            if Self::is_read_authorized_locked(&state, &normalized) {
                return Ok(normalized);
            }
            !Self::is_sensitive_app_data_file(&state, &normalized)
        };

        let raw_is_symlink = std::fs::symlink_metadata(raw)
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false);
        if should_check_fs_scope
            && (app.fs_scope().is_allowed(&normalized)
                || (!raw_is_symlink && app.fs_scope().is_allowed(raw)))
        {
            self.grant_read(Some(app), &normalized, true)?;
            return Ok(normalized);
        }

        Err("access denied: path is not authorized for reading".to_owned())
    }

    /// Verify that `raw` is authorized for writing (only native save dialog
    /// picks, `<stage_root>/deliver/*`, or scoped `$TEMP/export_*` targets).
    /// Read-only grants and ambient `fs_scope` entries are never sufficient.
    ///
    /// Chunked export writes (`export_write_file_buffer`) hit an O(1) in-memory
    /// fast path when `raw` matches a canonicalized write grant and is not a
    /// leaf symlink, avoiding per-chunk `canonicalize` syscalls.
    pub fn require_write(&self, raw: &Path) -> Result<PathBuf, String> {
        validate_basic_absolute_path(raw)?;
        let raw_key = PathKey::from_normalized(raw);
        let fast_hit = {
            let state = self.inner.lock();
            state.write_paths.contains(&raw_key)
        };
        if fast_hit {
            if let Ok(meta) = std::fs::symlink_metadata(raw) {
                if meta.file_type().is_symlink() {
                    return Err("access denied: path is not authorized for writing".to_owned());
                }
            }
            return Ok(PathBuf::from(plain_display_path(raw)));
        }
        let normalized = normalize_absolute_path(raw)?;
        let state = self.inner.lock();
        if Self::is_write_authorized_locked(&state, &normalized) {
            Ok(normalized)
        } else {
            Err("access denied: path is not authorized for writing".to_owned())
        }
    }

    pub fn temp_dir(&self) -> PathBuf {
        self.inner.lock().temp_dir.clone()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDialogFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

/// Open a native OS save dialog from Rust and register the user-chosen file as
/// an authorized write destination in [`AuthorizedPathRegistry`].
#[tauri::command]
pub async fn dialog_pick_save_path(
    app: AppHandle,
    #[allow(unused)] window: Window,
    auth: State<'_, AuthorizedPathRegistry>,
    default_path: Option<String>,
    title: Option<String>,
    filters: Option<Vec<SaveDialogFilter>>,
) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file();
    #[cfg(desktop)]
    {
        builder = builder.set_parent(&window);
    }
    if let Some(raw_default) = default_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let candidate = Path::new(raw_default);
        if candidate.is_file() || !candidate.exists() {
            if let (Some(parent), Some(file_name)) = (candidate.parent(), candidate.file_name()) {
                if parent.components().count() > 0 {
                    builder = builder.set_directory(parent);
                }
                builder = builder.set_file_name(file_name.to_string_lossy());
            } else {
                builder = builder.set_directory(candidate);
            }
        } else {
            builder = builder.set_directory(candidate);
        }
    }
    if let Some(title) = title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        builder = builder.set_title(title);
    }
    if let Some(filters) = filters {
        for filter in filters {
            let ext_refs: Vec<&str> = filter
                .extensions
                .iter()
                .map(String::as_str)
                .filter(|ext| !ext.is_empty())
                .collect();
            if !ext_refs.is_empty() {
                builder = builder.add_filter(&filter.name, &ext_refs);
            }
        }
    }

    let (tx, rx) = tokio::sync::oneshot::channel::<Option<FilePath>>();
    builder.save_file(move |selected| {
        let _ = tx.send(selected);
    });
    let selected = rx
        .await
        .map_err(|_| "save dialog closed unexpectedly".to_owned())?;

    match selected {
        None => Ok(None),
        Some(FilePath::Path(path)) => {
            let normalized = auth.grant_write(Some(&app), &path)?;
            Ok(Some(plain_display_path(&normalized)))
        }
        Some(FilePath::Url(url)) => Ok(Some(url.to_string())),
    }
}

fn is_foreign_os_absolute_path(trimmed: &str) -> bool {
    #[cfg(windows)]
    {
        // POSIX absolute path (e.g. `/Users/alice/clip.mp4`) from a macOS/Linux
        // `.rimp` project opened on Windows; keep it offline without blocking
        // authorization of valid local paths in the same project.
        trimmed.starts_with('/') && !trimmed.starts_with("//")
    }
    #[cfg(not(windows))]
    {
        // Windows drive-letter (`C:\...` or `C:/...`) or UNC (`\\server\share`)
        // path from a Windows `.rimp` project opened on macOS/Linux/mobile.
        let bytes = trimmed.as_bytes();
        (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'))
            || trimmed.starts_with(r"\\")
    }
}

fn filter_project_authorization_paths(
    auth: &AuthorizedPathRegistry,
    paths: &[String],
) -> Option<Vec<PathBuf>> {
    if paths.is_empty() || paths.len() > MAX_PROJECT_AUTHORIZE_BATCH {
        return None;
    }
    let mut normalized_paths = Vec::with_capacity(paths.len());
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || trimmed.starts_with("http://")
            || trimmed.starts_with("https://")
            || trimmed.starts_with("asset:")
        {
            return None;
        }
        // Android SAF `content://`, host `recording://`, and foreign-OS absolute
        // locators cannot be granted on this host OS; skip them instead of
        // aborting authorization for the remaining valid local assets.
        if trimmed.starts_with("content://")
            || trimmed.starts_with(crate::recording::RECORDING_PREFIX)
            || is_foreign_os_absolute_path(trimmed)
        {
            continue;
        }
        let normalized = normalize_absolute_path(Path::new(trimmed)).ok()?;
        if auth.is_sensitive_app_data_path(&normalized) {
            return None;
        }
        normalized_paths.push(normalized);
    }
    Some(normalized_paths)
}

/// Request host-native user confirmation before authorizing local media paths
/// referenced by an imported `.rimp` project file or legacy IndexedDB project.
#[tauri::command]
pub async fn media_authorize_project_paths(
    app: AppHandle,
    #[allow(unused)] window: Window,
    auth: State<'_, AuthorizedPathRegistry>,
    paths: Vec<String>,
) -> Result<bool, String> {
    let Some(normalized_paths) = filter_project_authorization_paths(&auth, &paths) else {
        return Ok(false);
    };
    let mut needs_prompt = Vec::new();
    for normalized in &normalized_paths {
        if auth.require_read(&app, normalized).is_err() {
            needs_prompt.push(normalized.clone());
        }
    }

    if needs_prompt.is_empty() {
        return Ok(true);
    }

    let preview: Vec<String> = needs_prompt
        .iter()
        .take(5)
        .map(|p| plain_display_path(p))
        .collect();
    let remainder = if needs_prompt.len() > 5 {
        format!("\n… {} more", needs_prompt.len() - 5)
    } else {
        String::new()
    };
    let message = format!(
        "Allow this project to read {} local media file(s)?\n\n{}{}",
        needs_prompt.len(),
        preview.join("\n"),
        remainder
    );

    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
    let mut dialog = app
        .dialog()
        .message(message)
        .title("Restore project media")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancel);
    #[cfg(desktop)]
    {
        dialog = dialog.parent(&window);
    }
    dialog.show(move |confirmed| {
        let _ = tx.send(confirmed);
    });
    let approved = rx
        .await
        .map_err(|_| "authorization dialog closed unexpectedly".to_owned())?;
    if !approved {
        return Ok(false);
    }

    for path in &normalized_paths {
        auth.grant_read(Some(&app), path, true)?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn test_root(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "rimecut-auth-paths-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create test root");
        dir
    }

    #[test]
    fn unauthorized_paths_are_rejected_and_read_grants_cannot_authorize_writes() {
        let root = test_root("read-write-separation");
        let data_dir = root.join("data");
        let stage_root = data_dir.join("pool");
        std::fs::create_dir_all(data_dir.join("media")).expect("media dir");
        std::fs::create_dir_all(stage_root.join("deliver")).expect("deliver dir");

        let secret = data_dir.join("network_sources.json");
        std::fs::write(&secret, b"{}").expect("secret");
        let external = root.join("clip.mp4");
        std::fs::write(&external, b"video").expect("clip");
        let out_file = root.join("exported.mp4");

        let registry = AuthorizedPathRegistry::default();
        registry.configure(data_dir.clone(), None, stage_root.clone(), None);

        // Unauthorized external file and sensitive app-data file are both denied.
        assert!(registry.require_read_registered(&external).is_err());
        assert!(registry.require_read_registered(&secret).is_err());
        assert!(registry.require_write(&external).is_err());
        assert!(registry.require_write(&secret).is_err());
        assert!(registry.require_write(&out_file).is_err());

        // App-owned media dir is readable, not writable by export sinks.
        let app_media = data_dir.join("media").join("imported.mp4");
        std::fs::write(&app_media, b"bytes").expect("app media");
        assert!(registry.require_read_registered(&app_media).is_ok());
        assert!(registry.require_write(&app_media).is_err());

        // Explicit read grant allows read, MUST NOT allow write.
        registry
            .grant_read::<tauri::Wry>(None, &external, true)
            .expect("grant read");
        assert!(registry.require_read_registered(&external).is_ok());
        assert!(registry.require_write(&external).is_err());

        // Explicit write grant allows write and read-back.
        registry
            .grant_write::<tauri::Wry>(None, &out_file)
            .expect("grant write");
        assert!(registry.require_write(&out_file).is_ok());
        assert!(registry.require_read_registered(&out_file).is_ok());

        // Stage deliver child is writable; path escaping deliver is denied.
        let staged = stage_root.join("deliver").join("job-1.mp4");
        assert!(registry.require_write(&staged).is_ok());
        let escaped = stage_root.join("deliver").join("..").join("evil.mp4");
        assert!(registry.require_write(&escaped).is_err());

        // Persistence round-trips read grants across restart.
        let reloaded = AuthorizedPathRegistry::default();
        let restored = reloaded.configure(data_dir, None, stage_root, None);
        assert_eq!(restored.len(), 1);
        assert!(reloaded.require_read_registered(&external).is_ok());
        assert!(reloaded.require_write(&external).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn non_persisted_read_grant_upgrades_to_persisted_across_restart() {
        let root = test_root("upgrade-persist");
        let data_dir = root.join("data");
        let stage_root = data_dir.join("pool");
        let exported = root.join("exported.mp4");
        std::fs::write(&exported, b"mp4").expect("exported");

        let registry = AuthorizedPathRegistry::default();
        registry.configure(data_dir.clone(), None, stage_root.clone(), None);

        // Export write grant adds an in-memory read grant (non-persisted).
        registry
            .grant_write::<tauri::Wry>(None, &exported)
            .expect("grant write");
        assert!(registry.require_read_registered(&exported).is_ok());

        // Later importing that exported clip upgrades the grant to persisted.
        registry
            .grant_read::<tauri::Wry>(None, &exported, true)
            .expect("upgrade read grant");

        let reloaded = AuthorizedPathRegistry::default();
        let restored = reloaded.configure(data_dir, None, stage_root, None);
        assert_eq!(restored.len(), 1);
        assert!(reloaded.require_read_registered(&exported).is_ok());
        assert!(reloaded.require_write(&exported).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn classify_persist_source_distinguishes_managed_temp_scoped_temp_and_non_ios_inbox() {
        let root = test_root("persist-source");
        let fake_temp = root.join("tmp");
        let outside = root.join("secret.txt");
        let fake_inbox = root.join("Work-Inbox").join("secret.pdf");
        std::fs::create_dir_all(&fake_temp).expect("fake temp");
        std::fs::create_dir_all(fake_inbox.parent().expect("inbox dir")).expect("inbox dir");
        std::fs::write(&outside, b"secret").expect("secret");
        std::fs::write(&fake_inbox, b"inbox-secret").expect("inbox secret");
        let managed_temp = fake_temp.join("rimecut_media_1234_clip.mp4");
        let other_temp = fake_temp.join("other_app_secret.txt");
        std::fs::write(&managed_temp, b"mp4").expect("managed temp");
        std::fs::write(&other_temp, b"other").expect("other temp");

        // Parent traversal containing `/tmp/` must be rejected.
        let traversal = fake_temp.join("..").join("secret.txt");
        assert!(classify_persist_source(&traversal, &fake_temp).is_err());

        // Non-temp permanent file returns Permanent (not copied).
        assert_eq!(
            classify_persist_source(&outside, &fake_temp).expect("permanent"),
            PersistSourceKind::Permanent
        );

        // Arbitrary `*-Inbox` directory on non-iOS must NOT be treated as a temp persist source.
        #[cfg(not(target_os = "ios"))]
        assert_eq!(
            classify_persist_source(&fake_inbox, &fake_temp).expect("desktop inbox"),
            PersistSourceKind::Permanent
        );

        // Managed RimeCut drag-drop temp file is classified as ManagedTemp.
        assert!(matches!(
            classify_persist_source(&managed_temp, &fake_temp).expect("managed"),
            PersistSourceKind::ManagedTemp(_)
        ));

        // Unmanaged third-party temp file requires explicit read authorization (ScopedTempOrInbox).
        assert!(matches!(
            classify_persist_source(&other_temp, &fake_temp).expect("scoped"),
            PersistSourceKind::ScopedTempOrInbox(_)
        ));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn sensitive_app_data_detection_handles_nonexistent_dirs_and_verbatim_paths() {
        let root = test_root("sensitive-data");
        let data_dir = root.join("data");
        let stage_root = data_dir.join("export-stage");
        std::fs::create_dir_all(&data_dir).expect("data dir");

        let registry = AuthorizedPathRegistry::default();
        registry.configure(data_dir.clone(), None, stage_root.clone(), None);

        let secret = data_dir.join("network_sources.json");
        let auth_file = data_dir.join(PERSISTED_STORE_FILENAME);
        let media_file = data_dir.join("media").join("clip.mp4");
        assert!(registry.is_sensitive_app_data_path(&secret));
        assert!(registry.is_sensitive_app_data_path(&auth_file));
        assert!(!registry.is_sensitive_app_data_path(&media_file));

        #[cfg(windows)]
        {
            let verbatim = PathBuf::from(format!(r"\\?\{}", plain_display_path(&secret)));
            assert!(registry.is_sensitive_app_data_path(&verbatim));
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn project_authorization_filter_skips_foreign_os_paths_without_blocking_local_assets() {
        let root = test_root("foreign-os-project-paths");
        let data_dir = root.join("data");
        let stage_root = data_dir.join("pool");
        std::fs::create_dir_all(&data_dir).expect("data dir");
        let local_clip = root.join("local.mp4");
        std::fs::write(&local_clip, b"video").expect("local clip");
        let secret = data_dir.join("network_sources.json");
        std::fs::write(&secret, b"{}").expect("secret");

        let registry = AuthorizedPathRegistry::default();
        registry.configure(data_dir, None, stage_root, None);

        let foreign = if cfg!(windows) {
            "/Users/alice/Movies/clip.mp4".to_owned()
        } else {
            r"C:\Users\alice\Videos\clip.mp4".to_owned()
        };
        let batch = vec![
            foreign,
            "content://media/external/video/42".to_owned(),
            "recording://abc/cam.mp4".to_owned(),
            local_clip.to_string_lossy().into_owned(),
        ];
        let accepted = filter_project_authorization_paths(&registry, &batch)
            .expect("foreign-OS paths should be skipped instead of failing the batch");
        assert_eq!(accepted.len(), 1);
        assert_eq!(
            PathKey::from_normalized(&accepted[0]),
            PathKey::from_normalized(
                &normalize_absolute_path(&local_clip).expect("normalize local clip")
            )
        );

        // Relative traversal and sensitive app-data files still reject the batch.
        assert!(
            filter_project_authorization_paths(&registry, &["../secret.mp4".to_owned()]).is_none()
        );
        assert!(filter_project_authorization_paths(
            &registry,
            &[secret.to_string_lossy().into_owned()]
        )
        .is_none());

        let _ = std::fs::remove_dir_all(&root);
    }
}
