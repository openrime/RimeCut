use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Arc;

#[cfg(target_os = "windows")]
use compositor::RenderFrameOptions;
use compositor::{FrameDescriptor, MaskMatte, MaskRasterRecipe, RasterizerFont, TextureRasterizer};
use effects::{ApplyEffectsOptions, EffectPass, UniformValue};
use masks::ApplyMaskFeatherOptions;
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Response};
use tauri::Manager;
use tauri::State;
use tauri_plugin_fs::FsExt;

use crate::native_plugins::NativePluginRegistry;

use super::state::{RenderRuntime, RenderState};
use super::texture_bridge;

const E2E_DATA_DIR_ENV: &str = "RIMECUT_DATA_DIR";
const E2E_WEBDRIVER_ENV: &str = "RIMECUT_E2E_WEBDRIVER";
const E2E_ISOLATION_ENV: &str = "RIMECUT_E2E_ISOLATION";
const MAX_MEDIA_RANGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_MEDIA_RANGES_COUNT: usize = 256;

#[cfg(any(target_os = "android", target_os = "ios"))]
const MOBILE_FALLBACK_FONT: &[u8] =
    include_bytes!("../../../../../rust/crates/compositor/tests/fixtures/NotoSans-Regular.ttf");
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaRange {
    pub start: u64,
    pub end: u64,
}
const E2E_FIXTURES_ENV: &str = "RIMECUT_E2E_FIXTURES";

pub(crate) fn persistent_data_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let may_override_data_dir = cfg!(debug_assertions)
        || std::env::var(E2E_WEBDRIVER_ENV).as_deref() == Ok("1")
        || std::env::var(E2E_ISOLATION_ENV).as_deref() == Ok("1");
    if may_override_data_dir {
        if let Some(value) = std::env::var_os(E2E_DATA_DIR_ENV) {
            let path = std::path::PathBuf::from(value);
            if path.is_absolute() {
                return Ok(path);
            }
            return Err(format!("{E2E_DATA_DIR_ENV} must be an absolute path"));
        }
    }
    app.path()
        .app_data_dir()
        .map_err(|error| format!("app data dir: {error}"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectPassInput {
    pub shader: String,
    pub uniforms: HashMap<String, UniformValueInput>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum UniformValueInput {
    Number(f32),
    Vector(Vec<f32>),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfoResponse {
    pub width: u32,
    pub height: u32,
    pub duration_secs: f64,
    pub frame_rate: f64,
    pub video_track_count: u32,
}

/// Copy a file from a temporary location (Inbox, tmp) to the app's persistent
/// media directory. Returns the destination path, or the original if it is
/// already in a permanent location.
#[tauri::command]
pub fn media_persist_file(app: tauri::AppHandle, source_path: String) -> Result<String, String> {
    let src = std::path::Path::new(&source_path);
    let src_str = src.to_string_lossy();
    if !src_str.contains("/tmp/") && !src_str.contains("-Inbox/") {
        return Ok(source_path);
    }

    let data_dir = persistent_data_dir(&app)?;
    let media_dir = data_dir.join("media");
    std::fs::create_dir_all(&media_dir).map_err(|e| format!("mkdir: {e}"))?;

    let filename = src
        .file_name()
        .ok_or_else(|| "no filename".to_string())?
        .to_string_lossy();
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest = media_dir.join(format!("{ts}_{filename}"));

    std::fs::copy(src, &dest).map_err(|e| format!("copy: {e}"))?;

    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn media_allow_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    app.fs_scope()
        .allow_file(&path)
        .map_err(|error| error.to_string())?;
    app.asset_protocol_scope()
        .allow_file(path)
        .map_err(|error| error.to_string())
}

fn resolve_e2e_fixture(
    fixtures_root: &std::path::Path,
    fixture_name: &str,
) -> Result<std::path::PathBuf, String> {
    let fixture = std::path::Path::new(fixture_name);
    let mut components = fixture.components();
    if !matches!(components.next(), Some(std::path::Component::Normal(_)))
        || components.next().is_some()
    {
        return Err("fixture name must be a single file name".into());
    }

    let root = fixtures_root
        .canonicalize()
        .map_err(|error| format!("canonicalize fixture root: {error}"))?;
    let path = root
        .join(fixture)
        .canonicalize()
        .map_err(|error| format!("canonicalize fixture: {error}"))?;
    if !path.starts_with(&root) || !path.is_file() {
        return Err("fixture is outside the configured root or is not a file".into());
    }
    Ok(path)
}

/// Drop the `\\?\` verbatim prefix that `canonicalize` adds on Windows.
///
/// The native file picker hands the app plain drive paths and the media
/// pipeline (fs scope, Media Foundation readers, asset URLs) is written against
/// those, so the E2E transport must return the same shape.
fn fixture_display_path(path: &std::path::Path) -> String {
    // `Path::strip_prefix` cannot match `\\?\` (it parses as the distinct
    // `Prefix(Verbatim)` component), so strip the textual prefix instead.
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

/// Resolve an E2E fixture to a native path so WebDriver exercises the same
/// desktop import path as the native file picker. Disabled outside E2E mode.
#[tauri::command]
pub fn e2e_resolve_fixture(app: tauri::AppHandle, fixture_name: String) -> Result<String, String> {
    if std::env::var(E2E_WEBDRIVER_ENV).as_deref() != Ok("1") {
        return Err("E2E fixture access is disabled".into());
    }
    let root = std::env::var_os(E2E_FIXTURES_ENV)
        .ok_or_else(|| format!("{E2E_FIXTURES_ENV} is required in E2E mode"))?;
    let path = resolve_e2e_fixture(std::path::Path::new(&root), &fixture_name)?;
    app.fs_scope()
        .allow_file(&path)
        .map_err(|error| error.to_string())?;
    Ok(fixture_display_path(&path))
}

#[cfg(test)]
mod e2e_fixture_tests {
    use super::{fixture_display_path, resolve_e2e_fixture};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn fixture_root() -> std::path::PathBuf {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after Unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("rimecut-e2e-fixture-{suffix}"))
    }

    #[test]
    fn resolves_only_files_directly_inside_fixture_root() {
        let root = fixture_root();
        std::fs::create_dir_all(root.join("nested")).expect("create fixture directories");
        std::fs::write(root.join("video.mp4"), b"fixture").expect("write fixture");
        std::fs::write(root.join("nested/video.mp4"), b"nested").expect("write nested fixture");

        let resolved = resolve_e2e_fixture(&root, "video.mp4").expect("resolve fixture");
        assert_eq!(resolved, root.join("video.mp4").canonicalize().unwrap());
        assert!(resolve_e2e_fixture(&root, "../video.mp4").is_err());
        assert!(resolve_e2e_fixture(&root, "nested/video.mp4").is_err());
        assert!(resolve_e2e_fixture(&root, "/tmp/video.mp4").is_err());
        assert!(resolve_e2e_fixture(&root, "missing.mp4").is_err());

        std::fs::remove_dir_all(root).expect("remove fixture directories");
    }

    #[test]
    fn returns_the_picker_shaped_path_without_a_verbatim_prefix() {
        let verbatim = std::path::Path::new(r"\\?\C:\media\VID_0001.insv");
        assert_eq!(fixture_display_path(verbatim), r"C:\media\VID_0001.insv");
        let plain = std::path::Path::new(r"C:\media\VID_0001.insv");
        assert_eq!(fixture_display_path(plain), r"C:\media\VID_0001.insv");
    }
}

#[tauri::command]
pub fn media_source_size(app: tauri::AppHandle, path: String) -> Result<u64, String> {
    if path.starts_with(crate::recording::RECORDING_PREFIX) {
        return crate::recording::open(&app, &path).map(|source| source.len());
    }
    app.fs_scope()
        .allow_file(&path)
        .map_err(|error| error.to_string())?;
    let metadata =
        std::fs::metadata(&path).map_err(|error| format!("stat media source: {error}"))?;
    if !metadata.is_file() {
        return Err("stat media source: path is not a regular file".to_owned());
    }
    Ok(metadata.len())
}

#[tauri::command]
pub fn media_read_range(
    app: tauri::AppHandle,
    path: String,
    start: u64,
    end: u64,
) -> Result<Response, String> {
    if path.starts_with(crate::recording::RECORDING_PREFIX) {
        return read_recording_ranges(&app, &path, &[MediaRange { start, end }]).map(Response::new);
    }
    app.fs_scope()
        .allow_file(&path)
        .map_err(|error| error.to_string())?;
    let file = std::fs::File::open(&path).map_err(|error| format!("open media source: {error}"))?;
    read_file_range(&file, start, end).map(Response::new)
}
fn read_exact_range_into(file: &std::fs::File, start: u64, out: &mut [u8]) -> Result<(), String> {
    #[cfg(unix)]
    use std::os::unix::fs::FileExt;
    #[cfg(windows)]
    use std::os::windows::fs::FileExt;

    let mut filled = 0usize;
    while filled < out.len() {
        let offset = start
            .checked_add(
                u64::try_from(filled).map_err(|_| "Media range offset overflow".to_owned())?,
            )
            .ok_or_else(|| "Media range offset overflow".to_owned())?;
        #[cfg(unix)]
        let read = file
            .read_at(&mut out[filled..], offset)
            .map_err(|error| format!("read media range: {error}"))?;
        #[cfg(windows)]
        let read = file
            .seek_read(&mut out[filled..], offset)
            .map_err(|error| format!("read media range: {error}"))?;
        #[cfg(not(any(unix, windows)))]
        let read = 0usize;
        if read == 0 {
            return Err(format!(
                "Media range ended after {filled} of {} bytes",
                out.len()
            ));
        }
        filled += read;
    }
    Ok(())
}

fn validate_media_range(range: &MediaRange, source_size: u64) -> Result<u64, String> {
    if range.end < range.start {
        return Err("Media range end precedes start".to_owned());
    }
    if range.end > source_size {
        return Err(format!(
            "Media range {}..{} exceeds source size {source_size}",
            range.start, range.end
        ));
    }
    Ok(range.end - range.start)
}

fn read_media_ranges(
    source_size: u64,
    ranges: &[MediaRange],
    read_exact: impl Fn(u64, &mut [u8]) -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    if ranges.len() > MAX_MEDIA_RANGES_COUNT {
        return Err(format!(
            "Media ranges count {} exceeds {MAX_MEDIA_RANGES_COUNT} limit",
            ranges.len()
        ));
    }

    let mut total_bytes = 0u64;
    for range in ranges {
        let len = validate_media_range(range, source_size)?;
        total_bytes = total_bytes
            .checked_add(len)
            .ok_or_else(|| "Media ranges total bytes overflow".to_owned())?;
        if total_bytes > MAX_MEDIA_RANGE_BYTES {
            return Err(format!(
                "Media range exceeds {MAX_MEDIA_RANGE_BYTES} byte limit"
            ));
        }
    }

    let total_alloc = usize::try_from(total_bytes)
        .map_err(|_| "Media range is too large for this platform".to_owned())?;
    let mut bytes = vec![0; total_alloc];
    let mut offset = 0usize;
    for range in ranges {
        let len = usize::try_from(range.end - range.start)
            .map_err(|_| "Media range is too large for this platform".to_owned())?;
        if len > 0 {
            read_exact(range.start, &mut bytes[offset..offset + len])?;
            offset += len;
        }
    }
    Ok(bytes)
}

fn read_file_ranges(file: &std::fs::File, ranges: &[MediaRange]) -> Result<Vec<u8>, String> {
    let size = file
        .metadata()
        .map_err(|error| format!("stat media source: {error}"))?
        .len();
    read_media_ranges(size, ranges, |start, out| {
        read_exact_range_into(file, start, out)
    })
}

fn read_recording_ranges(
    app: &tauri::AppHandle,
    locator: &str,
    ranges: &[MediaRange],
) -> Result<Vec<u8>, String> {
    let recording = crate::recording::open(app, locator)?;
    read_media_ranges(recording.len(), ranges, |start, out| {
        recording.read_exact_at(start, out)
    })
}

fn read_file_range(file: &std::fs::File, start: u64, end: u64) -> Result<Vec<u8>, String> {
    read_file_ranges(file, &[MediaRange { start, end }])
}

#[tauri::command]
pub fn media_read_ranges(
    app: tauri::AppHandle,
    path: String,
    ranges: Vec<MediaRange>,
) -> Result<Response, String> {
    if path.starts_with(crate::recording::RECORDING_PREFIX) {
        return read_recording_ranges(&app, &path, &ranges).map(Response::new);
    }
    app.fs_scope()
        .allow_file(&path)
        .map_err(|error| error.to_string())?;
    let file = std::fs::File::open(&path).map_err(|error| format!("open media source: {error}"))?;
    read_file_ranges(&file, &ranges).map(Response::new)
}

#[tauri::command]
pub async fn gpu_register_shader(
    state: State<'_, RenderState>,
    signature: effects::ShaderSignature,
) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.gpu.lock();
        let rt = guard
            .as_mut()
            .ok_or_else(|| state.missing_runtime("gpu_register_shader"))?;
        // A rejected program must not take the whole device session with it. Every
        // texture, program tap and readback ring providers own lives in this
        // runtime, and the frontend only learns that `gpu_init` succeeded, so
        // clearing it here made every later callback (decode texture upserts,
        // readback polls, pass submissions) answer "GPU not initialized" while no
        // one re-initialised. Only this program is unusable; report it.
        rt.compositor
            .register_plugin_shader_program(&rt.context, &signature)
            .map_err(|error| {
                eprintln!(
                    "[gpu] shader registration rejected id={}: {error}",
                    signature.id
                );
                format!("shader registration failed for {}: {error}", signature.id)
            })
    })
    .await
    .map_err(|error| format!("shader registration task failed: {error}"))?
}

#[tauri::command]
pub fn gpu_supports_storage_buffers(state: State<'_, RenderState>) -> Result<bool, String> {
    let guard = state.gpu.lock();
    let rt = guard.as_ref().ok_or("GPU not initialized")?;
    Ok(rt
        .context
        .device()
        .limits()
        .max_storage_buffers_per_shader_stage
        > 0)
}

// ── GPU commands (use state.gpu lock) ──

#[tauri::command]
pub async fn gpu_init(
    webview_window: tauri::WebviewWindow,
    state: State<'_, RenderState>,
) -> Result<bool, String> {
    if state.gpu.lock().is_some() {
        return Ok(true);
    }
    // Runtime construction awaits the adapter/device. Serialise it so two
    // callers cannot both build a runtime and drop each other's session.
    let _publish = state.gpu_init.clone().lock_owned().await;
    if state.gpu.lock().is_some() {
        return Ok(true);
    }
    // Plugin libraries are loaded during `setup`. Their WGSL and pass data
    // arrive later through the shared `render.shaderRegister` / `render.frame`
    // path, so GPU init no longer instantiates anything from a descriptor.
    let runtime = RenderRuntime::new(&webview_window).await?;

    let epoch = state.publish_runtime(runtime);
    eprintln!("[gpu] runtime published epoch={epoch}");
    Ok(true)
}

/// Session epoch the frontend holds: 0 while the host owns no runtime.
/// `gpu_init` resolving is not enough — the session can be replaced — so a
/// client that is about to route decode/render work into the host GPU checks
/// this first and re-initialises when it answers 0.
#[tauri::command]
pub fn gpu_runtime_epoch(state: State<'_, RenderState>) -> u64 {
    state.runtime_epoch()
}

#[tauri::command]
pub fn gpu_upload_texture(
    state: State<'_, RenderState>,
    id: String,
    rgba_data: Vec<u8>,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    let texture = texture_bridge::upload_rgba(&rt.context, &rgba_data, width, height);
    rt.compositor.upsert_texture(id, texture, width, height);
    Ok(())
}

#[tauri::command]
pub fn gpu_upload_lut3d_texture(
    state: State<'_, RenderState>,
    id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    upload_lut3d_asset(&state, id, &data)
}

pub fn upload_lut3d_asset(state: &RenderState, id: String, data: &[u8]) -> Result<(), String> {
    let mut guard = state.gpu.lock();
    let runtime = guard.as_mut().ok_or("GPU not initialized")?;
    runtime
        .compositor
        .register_lut3d_asset(&runtime.context, &id, data)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn gpu_upload_texture_bin(
    request: tauri::ipc::Request<'_>,
    state: State<'_, RenderState>,
) -> Result<(), String> {
    let headers = request.headers();
    let id = headers
        .get("x-texture-id")
        .ok_or("missing x-texture-id header")?
        .to_str()
        .map_err(|e| e.to_string())?
        .to_string();
    let width: u32 = headers
        .get("x-width")
        .ok_or("missing x-width header")?
        .to_str()
        .map_err(|e| e.to_string())?
        .parse()
        .map_err(|e: std::num::ParseIntError| e.to_string())?;
    let height: u32 = headers
        .get("x-height")
        .ok_or("missing x-height header")?
        .to_str()
        .map_err(|e| e.to_string())?
        .parse()
        .map_err(|e: std::num::ParseIntError| e.to_string())?;

    let rgba_data: Cow<'_, [u8]> = match request.body() {
        InvokeBody::Raw(bytes) => Cow::Borrowed(bytes),
        InvokeBody::Json(value) => {
            let values = if let Some(values) = value.as_array() {
                values.iter().collect::<Vec<_>>()
            } else if let Some(values) = value.as_object() {
                (0..values.len())
                    .map(|index| {
                        values
                            .get(&index.to_string())
                            .ok_or("JSON byte object has a non-contiguous index")
                    })
                    .collect::<Result<Vec<_>, _>>()?
            } else {
                return Err("expected raw binary body or JSON byte array fallback".into());
            };
            let mut bytes = Vec::with_capacity(values.len());
            for value in values {
                let byte = value
                    .as_u64()
                    .filter(|value| *value <= u8::MAX as u64)
                    .ok_or("JSON byte body contains a value outside 0..=255")?;
                bytes.push(byte as u8);
            }
            Cow::Owned(bytes)
        }
    };

    let mut guard = state.gpu.lock();
    let rt = guard
        .as_mut()
        .ok_or_else(|| state.missing_runtime("gpu_upload_texture_bin"))?;
    let texture = texture_bridge::upload_rgba(&rt.context, rgba_data.as_ref(), width, height);
    rt.compositor.upsert_texture(id, texture, width, height);
    Ok(())
}

pub fn load_image_texture(state: &RenderState, id: String, path: String) -> Result<(), String> {
    let img = image::open(&path).map_err(|e| format!("failed to load image '{}': {}", path, e))?;
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    let texture = texture_bridge::upload_rgba(&rt.context, rgba.as_raw(), w, h);
    rt.compositor.upsert_texture(id, texture, w, h);
    Ok(())
}

#[tauri::command]
pub fn texture_load_image(
    state: State<'_, RenderState>,
    id: String,
    path: String,
) -> Result<(), String> {
    load_image_texture(&state, id, path)
}

pub fn upload_solid_color_texture(
    state: &RenderState,
    id: String,
    color: &str,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let rgba = TextureRasterizer::rasterize_solid_color(width, height, color)?;
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    let texture = texture_bridge::upload_rgba(&rt.context, &rgba, width, height);
    rt.compositor.upsert_texture(id, texture, width, height);
    Ok(())
}
pub fn upload_linear_gradient_texture(
    state: &RenderState,
    id: String,
    width: u32,
    height: u32,
    angle_degrees: f32,
    start_color: &str,
    end_color: &str,
) -> Result<(), String> {
    let rgba = rasterize_linear_gradient(width, height, angle_degrees, start_color, end_color)?;
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    let texture = texture_bridge::upload_rgba(&rt.context, &rgba, width, height);
    rt.compositor.upsert_texture(id, texture, width, height);
    Ok(())
}

fn rasterize_linear_gradient(
    width: u32,
    height: u32,
    angle_degrees: f32,
    start_color: &str,
    end_color: &str,
) -> Result<Vec<u8>, String> {
    TextureRasterizer::rasterize_linear_gradient(
        width,
        height,
        angle_degrees,
        start_color,
        end_color,
    )
}

pub fn upload_mask_shape_texture(
    state: &RenderState,
    id: String,
    width: u32,
    height: u32,
    shape: &str,
    x: f32,
    y: f32,
    mask_width: f32,
    mask_height: f32,
) -> Result<(), String> {
    let rgba = rasterize_mask_shape(width, height, shape, x, y, mask_width, mask_height)?;
    upload_mask_rgba(state, id, width, height, rgba)
}

/// Materialize any neutral public recipe JSON (solid/gradient/mask/graphic/text
/// /css-background). Only this upload boundary copies RGBA; every recipe kind
/// is evaluated by the shared compositor crate.
pub fn upload_recipe_texture(
    state: &RenderState,
    id: String,
    recipe_json: &str,
) -> Result<(), String> {
    upload_recipe_texture_with_font(state, id, recipe_json, None)
}

/// Same as [`upload_recipe_texture`], but text recipes can carry host-supplied
/// font bytes (portable IPC). They are parsed once and retained in the shared
/// font cache; absent bytes fall back to the cached system font resolver.
pub fn upload_recipe_texture_with_font(
    state: &RenderState,
    id: String,
    recipe_json: &str,
    font_bytes: Option<&[u8]>,
) -> Result<(), String> {
    upload_recipe_texture_with_resources(state, id, recipe_json, None, font_bytes)
}

pub fn upload_recipe_texture_with_matte(
    state: &RenderState,
    id: String,
    recipe_json: &str,
    matte: Option<(&[u8], u32, u32)>,
) -> Result<(), String> {
    upload_recipe_texture_with_resources(state, id, recipe_json, matte, None)
}

fn upload_recipe_texture_with_resources(
    state: &RenderState,
    id: String,
    recipe_json: &str,
    matte: Option<(&[u8], u32, u32)>,
    font_bytes: Option<&[u8]>,
) -> Result<(), String> {
    let value: serde_json::Value = serde_json::from_str(recipe_json)
        .map_err(|error| format!("invalid texture recipe: {error}"))?;
    let kind = value
        .get("kind")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let width = value
        .get("width")
        .and_then(serde_json::Value::as_u64)
        .and_then(|number| u32::try_from(number).ok())
        .unwrap_or(0);
    let height = value
        .get("height")
        .and_then(serde_json::Value::as_u64)
        .and_then(|number| u32::try_from(number).ok())
        .unwrap_or(0);
    if width == 0 || height == 0 {
        return Err(format!("{kind} recipe is missing non-zero dimensions"));
    }
    let is_text = kind == "text"
        || (kind == "mask-shape"
            && value.get("shape").and_then(serde_json::Value::as_str) == Some("text"));
    let font = if is_text {
        let text = if kind == "mask-shape" {
            value.get("text")
        } else {
            Some(&value)
        };
        let string = |key: &str, fallback: &str| -> String {
            text.and_then(|text| text.get(key))
                .and_then(serde_json::Value::as_str)
                .unwrap_or(fallback)
                .to_owned()
        };
        Some(cached_font(
            state,
            &string("fontFamily", "sans-serif"),
            &string("fontWeight", "normal"),
            &string("fontStyle", "normal"),
            font_bytes,
        )?)
    } else {
        None
    };
    let matte = matte.map(|(data, width, height)| MaskMatte::rgba(data, width, height));
    let rgba =
        TextureRasterizer::rasterize_recipe_with_resources(recipe_json, matte, font.as_deref())?;
    upload_mask_rgba(state, id, width, height, rgba)
}

pub fn upload_mask_recipe_texture(
    state: &RenderState,
    id: String,
    recipe_json: &str,
    matte: Option<(&[u8], u32, u32)>,
) -> Result<(), String> {
    let recipe: MaskRasterRecipe = serde_json::from_str(recipe_json)
        .map_err(|error| format!("invalid mask-shape recipe: {error}"))?;
    let font = match &recipe.text {
        Some(text) if recipe.shape == "text" => Some(cached_font(
            state,
            &text.font_family,
            &text.font_weight,
            &text.font_style,
            None,
        )?),
        _ => None,
    };
    let matte = matte.map(|(data, width, height)| MaskMatte::rgba(data, width, height));
    let rgba = TextureRasterizer::rasterize_mask_with_resources(&recipe, matte, font.as_deref())?;
    let width = if recipe.width == 0 { 1 } else { recipe.width };
    let height = if recipe.height == 0 { 1 } else { recipe.height };
    upload_mask_rgba(state, id, width, height, rgba)
}

fn upload_mask_rgba(
    state: &RenderState,
    id: String,
    width: u32,
    height: u32,
    rgba: Vec<u8>,
) -> Result<(), String> {
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    let texture = texture_bridge::upload_rgba(&rt.context, &rgba, width, height);
    rt.compositor.upsert_texture(id, texture, width, height);
    Ok(())
}

fn rasterize_mask_shape(
    width: u32,
    height: u32,
    shape: &str,
    x: f32,
    y: f32,
    mask_width: f32,
    mask_height: f32,
) -> Result<Vec<u8>, String> {
    TextureRasterizer::rasterize_mask(&MaskRasterRecipe {
        width,
        height,
        shape: shape.to_owned(),
        x,
        y,
        mask_width,
        mask_height,
        ..MaskRasterRecipe::default()
    })
}

fn cached_font(
    state: &RenderState,
    font_family: &str,
    font_weight: &str,
    font_style: &str,
    font_bytes: Option<&[u8]>,
) -> Result<Arc<RasterizerFont>, String> {
    if let Some(bytes) = font_bytes {
        let mut cache = state.fonts.lock();
        if let Some(font) = cache.by_bytes.get(bytes) {
            return Ok(Arc::clone(font));
        }
        let font = Arc::new(RasterizerFont::from_bytes(bytes)?);
        cache.by_bytes.insert(bytes.to_vec(), Arc::clone(&font));
        return Ok(font);
    }
    let cache_key = format!("system:{font_family}:{font_weight}:{font_style}");
    let mut cache = state.fonts.lock();
    if let Some(font) = cache.by_family.get(&cache_key) {
        return Ok(Arc::clone(font));
    }
    let bytes = {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let fallback_paths = [
                "/system/fonts/Roboto-Regular.ttf",
                "/system/fonts/NotoSans-Regular.ttf",
                "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
            ];
            fallback_paths
                .iter()
                .find_map(|path| std::fs::read(path).ok())
                .unwrap_or_else(|| MOBILE_FALLBACK_FONT.to_vec())
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            use font_kit::family_name::FamilyName;
            use font_kit::properties::{Properties, Style, Weight};
            use font_kit::source::SystemSource;
            let mut properties = Properties::new();
            if font_weight == "bold"
                || font_weight
                    .parse::<u16>()
                    .map(|weight| weight >= 600)
                    .unwrap_or(false)
            {
                properties.weight = Weight::BOLD;
            }
            properties.style = if font_style.eq_ignore_ascii_case("italic") {
                Style::Italic
            } else if font_style.eq_ignore_ascii_case("oblique") {
                Style::Oblique
            } else {
                Style::Normal
            };
            let handle = SystemSource::new()
                .select_best_match(
                    &[
                        FamilyName::Title(font_family.to_owned()),
                        FamilyName::SansSerif,
                    ],
                    &properties,
                )
                .map_err(|error| format!("font selection failed: {error}"))?;
            let system_font = handle
                .load()
                .map_err(|error| format!("font load failed: {error}"))?;
            let bytes = system_font
                .copy_font_data()
                .ok_or("selected system font has no copyable data")?;
            bytes.as_ref().to_vec()
        }
    };
    let font = Arc::new(RasterizerFont::from_bytes(&bytes)?);
    cache.by_family.insert(cache_key, Arc::clone(&font));
    Ok(font)
}

#[tauri::command]
pub fn gpu_release_texture(
    state: State<'_, RenderState>,
    id: String,
    retain_image: Option<bool>,
) -> Result<(), String> {
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    #[cfg(target_os = "windows")]
    {
        if retain_image.unwrap_or(false) {
            // Retain the incoming picture too, even when it has not reached
            // import yet. A producer's held response can still name this ID
            // after its publication dependency is returned.
            drain_windows_publications(&state, rt)?;
        }
        state.windows_publications.discard_texture(&id);
    }
    if !retain_image.unwrap_or(false) {
        rt.release_texture(&id);
    }
    Ok(())
}

/// Set demand for normalized Y alongside RGB for these decoder owners.
#[tauri::command]
pub fn gpu_set_analysis_luma(
    state: State<'_, RenderState>,
    media_ids: Vec<String>,
    enabled: bool,
) -> bool {
    #[cfg(target_os = "windows")]
    {
        let mut guard = state.gpu.lock();
        let Some(runtime) = guard.as_mut() else {
            return false;
        };
        for id in media_ids {
            if enabled {
                runtime.analysis_luma_owners.insert(id);
            } else {
                runtime.analysis_luma_owners.remove(&id);
            }
        }
        true
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (state, media_ids, enabled);
        false
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn drain_windows_publications(
    state: &RenderState,
    runtime: &mut RenderRuntime,
) -> Result<(), String> {
    state.windows_publications.drain(runtime)
}

#[derive(Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedPublicationTexture {
    pub texture_id: String,
    pub width: u32,
    pub height: u32,
}

#[cfg(any(target_os = "windows", test))]
fn validate_expected_publication_textures_with(
    expected: &[ExpectedPublicationTexture],
    mut has_texture: impl FnMut(&str, u32, u32) -> bool,
) -> Result<(), String> {
    for entry in expected {
        if !has_texture(&entry.texture_id, entry.width, entry.height) {
            return Err(format!(
                "native playback publication texture '{}' ({}x{}) is missing or has mismatched dimensions",
                entry.texture_id, entry.width, entry.height
            ));
        }
    }
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
fn drain_native_publications_inner(
    state: &RenderState,
    expected_textures: Option<Vec<ExpectedPublicationTexture>>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let expected = expected_textures.unwrap_or_default();
        let mut guard = state.gpu.lock();
        if let Some(runtime) = guard.as_mut() {
            drain_windows_publications(state, runtime)?;
            let compositor = &runtime.compositor;
            validate_expected_publication_textures_with(&expected, |id, width, height| {
                compositor.reuse_texture(id, width, height).is_some()
            })?;
        } else if !expected.is_empty() {
            return Err(state.missing_runtime("gpu_drain_native_publications"));
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (state, expected_textures);
    Ok(())
}

#[tauri::command]
pub async fn gpu_drain_native_publications(
    state: State<'_, RenderState>,
    expected_textures: Option<Vec<ExpectedPublicationTexture>>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let state = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            drain_native_publications_inner(&state, expected_textures)
        })
        .await
        .map_err(|error| format!("native publication drain task failed: {error}"))??;
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (state, expected_textures);
    Ok(())
}

/// Development-only, on-demand, bounded metadata. IDs are request-scoped
/// digests, never media paths or opaque GPU handles. This is one Rust sample,
/// not an atomic snapshot of the JS mapping and native publication queue.
#[tauri::command]
pub fn gpu_texture_snapshot(
    state: State<'_, RenderState>,
    request_id: String,
) -> Result<serde_json::Value, String> {
    if !cfg!(debug_assertions) {
        return Err("Texture diagnostics are unavailable in production".into());
    }
    if request_id.is_empty()
        || request_id.len() > 64
        || !request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("Invalid diagnostic request ID".into());
    }
    use sha2::{Digest, Sha256};
    let guard = state.gpu.lock();
    let epoch = state.gpu_epoch.load(std::sync::atomic::Ordering::SeqCst);
    let entries: Vec<_> = guard
        .as_ref()
        .map(|rt| rt.compositor.texture_snapshot(128))
        .unwrap_or_default()
        .into_iter()
        .map(|entry| {
            let mut hash = Sha256::new();
            hash.update(request_id.as_bytes());
            hash.update([0]);
            hash.update(entry.texture_id.as_bytes());
            serde_json::json!({
                "textureKey": format!("{:x}", hash.finalize()),
                "width": entry.width, "height": entry.height,
                "publicationState": "present-at-sample"
            })
        })
        .collect();
    Ok(serde_json::json!({
        "requestId": request_id, "epoch": epoch, "runtimeAvailable": guard.is_some(),
        "sampledAtMs": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "Clock precedes UNIX epoch")?.as_millis() as u64,
        "limit": 128, "possiblyTruncated": entries.len() == 128, "entries": entries
    }))
}

/// Explicit native-to-Worker pixel boundary. Opaque device handles never cross it.
#[tauri::command]
pub async fn gpu_read_texture_rgba(
    state: State<'_, RenderState>,
    texture_id: String,
    width: u32,
    height: u32,
) -> Result<Response, String> {
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return Err("invalid native readback dimensions".into());
    }
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.gpu.lock();
        let rt = guard.as_mut().ok_or("GPU not initialized")?;
        #[cfg(target_os = "windows")]
        drain_windows_publications(&state, rt)?;
        let texture = rt
            .compositor
            .reuse_texture(&texture_id, width, height)
            .ok_or("native preview texture is missing or has different dimensions")?;
        texture_bridge::readback_rgba(&rt.context, texture, width, height).map(Response::new)
    })
    .await
    .map_err(|error| format!("native preview readback task: {error}"))?
}

#[tauri::command]
pub async fn gpu_render_frame(
    state: State<'_, RenderState>,
    frame: FrameDescriptor,
    request_id: Option<String>,
    independent: Option<bool>,
) -> Result<Response, super::error::RenderCommandError> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (pending, epoch) = {
            let mut guard = state.gpu.lock();
            let epoch = state.gpu_epoch.load(std::sync::atomic::Ordering::SeqCst);
            let rt = guard.as_mut().ok_or_else(|| {
                super::error::RenderCommandError::host(
                    "runtime-unavailable",
                    state.missing_runtime("gpu_render_frame"),
                    "gpu_render_frame",
                    epoch,
                )
            })?;
            #[cfg(target_os = "windows")]
            drain_windows_publications(&state, rt).map_err(|error| {
                super::error::RenderCommandError::host(
                    "publication-failed",
                    error,
                    "gpu_render_frame",
                    epoch,
                )
            })?;
            let (texture, commands) = if independent.unwrap_or(false) {
                rt.compositor
                    .encode_independent_frame_to_texture(&rt.context, &frame)
            } else {
                rt.compositor.encode_frame_to_texture(&rt.context, &frame)
            }
            .map_err(|error| {
                super::error::RenderCommandError::core(error, "gpu_render_frame", epoch)
                    .with_request(request_id.as_deref())
            })?;
            let ring = rt.readback_ring.get_or_insert_with(|| {
                texture_bridge::ReadbackRing::new(&rt.context, frame.width, frame.height)
            });
            (
                ring.submit(&rt.context, commands, &texture, frame.width, frame.height),
                epoch,
            )
        };
        let (rgba, capacity, buffer) = pending.wait_and_read().map_err(|error| {
            super::error::RenderCommandError::host(
                "readback-failed",
                error,
                "gpu_render_frame",
                epoch,
            )
            .with_request(request_id.as_deref())
        })?;
        {
            let mut guard = state.gpu.lock();
            if state.gpu_epoch.load(std::sync::atomic::Ordering::SeqCst) == epoch {
                if let Some(ring) = guard.as_mut().and_then(|rt| rt.readback_ring.as_mut()) {
                    ring.recycle(capacity, buffer);
                }
            }
        }
        Ok(Response::new(rgba))
    })
    .await
    .map_err(|error| {
        super::error::RenderCommandError::host(
            "task-failed",
            format!("GPU render task failed: {error}"),
            "gpu_render_frame",
            0,
        )
    })?
}

#[tauri::command]
pub async fn gpu_sample_output_tap(
    state: State<'_, RenderState>,
    capture_id: String,
    width: u32,
    height: u32,
) -> Result<Response, String> {
    if !(1..=2048).contains(&width) || !(1..=2048).contains(&height) {
        return Err("scope sample dimensions must be between 1 and 2048".into());
    }
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.gpu.lock();
        let Some(rt) = guard.as_mut() else {
            return Ok(Response::new(Vec::new()));
        };
        let Some(texture) = rt.compositor.output_tap_texture(&capture_id).cloned() else {
            return Ok(Response::new(Vec::new()));
        };
        texture_bridge::sample_scope_texture(
            &rt.context,
            &mut rt.compositor,
            &texture,
            width,
            height,
        )
        .map(Response::new)
    })
    .await
    .map_err(|error| format!("scope sample task failed: {error}"))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeGpuProgramStep {
    after_passes: usize,
    plugin_id: String,
    operation: String,
    namespace: String,
    buffers: Vec<String>,
}

#[tauri::command]
pub async fn gpu_run_program_passes(
    state: State<'_, RenderState>,
    registry: State<'_, Arc<NativePluginRegistry>>,
    mut submission: compositor::ProgramPassSubmission,
    request_id: Option<String>,
    native_gpu_step: Option<NativeGpuProgramStep>,
    prior_submissions: Option<Vec<compositor::ProgramPassSubmission>>,
) -> Result<Response, super::error::RenderCommandError> {
    let state = state.inner().clone();
    #[cfg(target_os = "windows")]
    let registry = Arc::clone(registry.inner());
    #[cfg(not(target_os = "windows"))]
    let _ = registry;
    tauri::async_runtime::spawn_blocking(move || {
        let readbacks = {
            let mut guard = state.gpu.lock();
            let epoch = state.gpu_epoch.load(std::sync::atomic::Ordering::SeqCst);
            let rt = guard.as_mut().ok_or_else(|| {
                super::error::RenderCommandError::host(
                    "runtime-unavailable",
                    state.missing_runtime("gpu_run_program_passes"),
                    "gpu_run_program_passes",
                    epoch,
                )
            })?;
            #[cfg(target_os = "windows")]
            drain_windows_publications(&state, rt).map_err(|error| {
                super::error::RenderCommandError::host(
                    "publication-failed",
                    error,
                    "gpu_run_program_passes",
                    epoch,
                )
            })?;
            let core_error = |error| {
                super::error::RenderCommandError::core(error, "gpu_run_program_passes", epoch)
                    .with_request(request_id.as_deref())
            };
            if let Some(prior) = prior_submissions {
                if !prior.is_empty() {
                    rt.compositor
                        .run_program_passes_batch(&rt.context, &prior)
                        .map_err(core_error)?;
                }
            }
            if let Some(step) = native_gpu_step {
                let step_error = |message: String| {
                    super::error::RenderCommandError::host(
                        "native-gpu-program-failed",
                        message,
                        "gpu_run_program_passes",
                        epoch,
                    )
                    .with_request(request_id.as_deref())
                };
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = step;
                    return Err(step_error("Native GPU program interop requires Windows".into()));
                }
                #[cfg(target_os = "windows")]
                {
                    if step.after_passes == 0
                        || step.after_passes >= submission.passes.len()
                        || submission.passes.iter().any(|pass| {
                            pass.readback.is_some() || pass.op == effects::PassOp::Readback
                        })
                    {
                        return Err(step_error(
                            "A native GPU step requires passes before and after it, without readbacks"
                                .into(),
                        ));
                    }
                    let program = crate::native_plugins::prepare_d3d12_program_locked(
                        &registry,
                        rt,
                        &step.plugin_id,
                        &step.namespace,
                        &step.buffers,
                    )
                    .map_err(step_error)?;
                    let remaining = submission.passes.split_off(step.after_passes);
                    rt.compositor
                        .run_program_passes(&rt.context, &submission)
                        .map_err(core_error)?;
                    crate::native_plugins::invoke_d3d12_program_locked(
                        program,
                        rt,
                        epoch,
                        &step.operation,
                    )
                    .map_err(step_error)?;
                    submission.passes = remaining;
                }
            }
            rt.compositor
                .run_program_passes(&rt.context, &submission)
                .map_err(core_error)?
        };
        super::readback_transport::encode_readbacks(&readbacks)
            .map(Response::new)
            .map_err(|error| {
                super::error::RenderCommandError::host(
                    "readback-transport-failed",
                    error,
                    "gpu_run_program_passes",
                    0,
                )
            })
    })
    .await
    .map_err(|error| {
        super::error::RenderCommandError::host(
            "task-failed",
            format!("GPU program task failed: {error}"),
            "gpu_run_program_passes",
            0,
        )
    })?
}

/// Drop the named GPU resources a provider owns. Empty namespace clears all.
#[tauri::command]
pub fn gpu_reset_program_resources(
    state: State<'_, RenderState>,
    namespace: Option<String>,
) -> Result<(), String> {
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    rt.compositor
        .reset_program_resources(namespace.as_deref().unwrap_or(""));
    Ok(())
}

/// Drop transient intermediate/output pool textures and effect ping-pong
/// buffers while keeping uploaded media textures, program resources, pipelines
/// and LUT assets. Called when an export finishes or cancels so high-resolution
/// export scratch targets return to the GPU allocator immediately.
#[tauri::command]
pub fn gpu_trim_transient_pools(state: State<'_, RenderState>) -> Result<(), String> {
    let mut guard = state.gpu.lock();
    let Some(rt) = guard.as_mut() else {
        return Ok(());
    };
    rt.compositor.trim_transient_pools();
    rt.effects.trim_transient_buffers();
    Ok(())
}

/// Release every session-scoped GPU resource for a codec/host session switch:
/// textures, program resources, readback staging, intermediate pools, output
/// taps and the preview readback ring. The shared GPU context, device,
/// pipelines and registered shader programs stay alive, so the runtime is
/// rebuilt in place by the next activation. Refuses while export still owns
/// surfaces.
#[tauri::command]
pub fn gpu_release_session_resources(state: State<'_, RenderState>) -> Result<(), String> {
    let mut guard = state.gpu.lock();
    // A session that is already gone owns nothing; release stays idempotent.
    let Some(rt) = guard.as_mut() else {
        return Ok(());
    };
    #[cfg(target_os = "windows")]
    if !rt.export_targets.is_empty() {
        return Err(format!(
            "export owns {} GPU surface(s); refusing to release the session",
            rt.export_targets.len()
        ));
    }
    #[cfg(target_os = "windows")]
    state.windows_publications.release_pending();
    #[cfg(target_os = "windows")]
    rt.planar_generations.clear();
    rt.compositor.release_session_resources();
    #[cfg(target_os = "windows")]
    rt.planar_imports.clear();
    rt.effects.release_session_resources();
    rt.readback_ring = None;
    Ok(())
}

#[tauri::command]
pub fn gpu_apply_effect(
    state: State<'_, RenderState>,
    rgba_data: Vec<u8>,
    width: u32,
    height: u32,
    passes: Vec<EffectPassInput>,
) -> Result<Response, String> {
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;

    let source = texture_bridge::upload_rgba(&rt.context, &rgba_data, width, height);
    let effect_passes: Vec<EffectPass> = passes.into_iter().map(convert_effect_pass).collect();

    let result = rt
        .effects
        .apply(
            &rt.context,
            ApplyEffectsOptions {
                source: &source,
                aux_textures: &[],
                aux_textures_2: &[],
                aux_storage_buffers: &[],
                width,
                height,
                passes: &effect_passes,
                time: 0.0,
            },
        )
        .map_err(|e| e.to_string())?;

    let rgba = texture_bridge::readback_rgba(&rt.context, &result, width, height)?;
    Ok(Response::new(rgba))
}

fn convert_effect_pass(input: EffectPassInput) -> EffectPass {
    let uniforms = input
        .uniforms
        .into_iter()
        .map(|(k, v)| {
            let value = match v {
                UniformValueInput::Number(n) => UniformValue::Number(n),
                UniformValueInput::Vector(v) => UniformValue::Vector(v),
            };
            (k, value)
        })
        .collect();
    EffectPass {
        shader: input.shader,
        uniforms,
        packed_params: None,
        aux_texture_id: None,
        lut3d_asset_id: None,
        bindings: Default::default(),
        capture_id: None,
        capture_only: false,
        ..Default::default()
    }
}

#[tauri::command]
pub fn gpu_apply_mask_feather(
    state: State<'_, RenderState>,
    mask_data: Vec<u8>,
    width: u32,
    height: u32,
    feather: f32,
) -> Result<Response, String> {
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;

    let mask = texture_bridge::upload_rgba(&rt.context, &mask_data, width, height);

    let result = rt.masks.apply_mask_feather(
        &rt.context,
        ApplyMaskFeatherOptions {
            mask: &mask,
            width,
            height,
            feather,
        },
    );

    let rgba = texture_bridge::readback_rgba(&rt.context, &result, width, height)?;
    Ok(Response::new(rgba))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuAdapterInfoResponse {
    pub name: String,
    pub backend: String,
}

/// Create the GPU-backed browser stream on its owning WebView thread.
#[tauri::command]
pub async fn gpu_preview_stream_open(
    window: tauri::WebviewWindow,
    state: State<'_, RenderState>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        use windows_core::{IUnknown, Interface, GUID};
        let origin = window
            .url()
            .map_err(|e| e.to_string())?
            .origin()
            .ascii_serialization();
        let state = state.inner().clone();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let completion_window = window.clone();
        window
            .with_webview(move |webview| {
                let result = (|| {
                    let environment: IUnknown =
                        webview.environment().cast().map_err(|e| e.to_string())?;
                    let iid = GUID::from_u128(0x96c27a45_f142_4873_80ad_9d0cd899b2b9);
                    let mut raw = std::ptr::null_mut();
                    // SAFETY: this is the live WebView environment on its owning
                    // thread; successful QI returns one owned COM reference.
                    unsafe {
                        (Interface::vtable(&environment).QueryInterface)(
                            Interface::as_raw(&environment),
                            &iid,
                            &mut raw,
                        )
                    }
                    .ok()
                    .map_err(|e| format!("WebView texture streaming unavailable: {e}"))?;
                    if raw.is_null() {
                        return Err("WebView texture stream interface missing".into());
                    }
                    // SAFETY: the successful QI above transferred one reference.
                    let environment = unsafe { IUnknown::from_raw(raw) };
                    let guard = state.gpu.lock();
                    let runtime = guard.as_ref().ok_or("host GPU unavailable")?;
                    super::webview_transport::initialize(
                        &environment,
                        &origin,
                        &runtime.context,
                        runtime
                            .video_device
                            .as_ref()
                            .ok_or("native video device unavailable")?,
                        state.runtime_epoch_unchecked(),
                        completion_window.clone(),
                    )
                })();
                let _ = sender.send(result);
            })
            .map_err(|e| e.to_string())?;
        receiver.await.map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, state);
        Err("GPU preview streaming unavailable on this platform".into())
    }
}

#[tauri::command]
pub async fn gpu_preview_stream_present(
    window: tauri::WebviewWindow,
    state: State<'_, RenderState>,
    stream_id: String,
    frame: FrameDescriptor,
    sequence: u64,
    prepare_submissions: Option<Vec<compositor::ProgramPassSubmission>>,
) -> Result<serde_json::Value, super::error::RenderCommandError> {
    #[cfg(target_os = "windows")]
    {
        let prepare_submissions = prepare_submissions.unwrap_or_default();
        let state = state.inner().clone();
        let mut prepare_consumed = false;
        // When deferred prepare passes (e.g. optical-flow compute graphs) are
        // attached, execute publication drain + `run_program_passes_batch` on
        // `spawn_blocking` off the Win32 main UI thread so heavy CPU pass
        // recording never stalls WebView2 COM / `poll_completions`, while
        // ordinary frames with empty `prepare_submissions` keep the zero-hop
        // direct path straight into `window.with_webview`.
        if !prepare_submissions.is_empty() {
            let prep_state = state.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let mut guard = prep_state.gpu.lock();
                let epoch = prep_state.runtime_epoch_unchecked();
                let runtime = guard.as_mut().ok_or_else(|| {
                    super::error::RenderCommandError::host(
                        "runtime-unavailable",
                        "host GPU unavailable".into(),
                        "gpu_preview_stream_present",
                        epoch,
                    )
                })?;
                drain_windows_publications(&prep_state, runtime).map_err(|error| {
                    super::error::RenderCommandError::host(
                        "publication-failed",
                        error,
                        "gpu_preview_stream_present",
                        epoch,
                    )
                })?;
                runtime
                    .compositor
                    .run_program_passes_batch(&runtime.context, &prepare_submissions)
                    .map_err(|err| {
                        super::error::RenderCommandError::prepare(
                            err,
                            "gpu_preview_stream_present",
                            epoch,
                        )
                    })
            })
            .await
            .map_err(|error| {
                super::error::RenderCommandError::host(
                    "task-failed",
                    error.to_string(),
                    "gpu_preview_stream_present",
                    0,
                )
            })??;
            prepare_consumed = true;
        }
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .with_webview(move |_| {
                let result = (|| {
                    let epoch = state.runtime_epoch_unchecked();
                    if let Some(mut early) =
                        super::webview_transport::check_ready_before_render(epoch, &stream_id)
                            .map_err(|error| {
                                super::error::RenderCommandError::host(
                                    "gpu-failed",
                                    error,
                                    "gpu_preview_stream_present",
                                    epoch,
                                )
                            })?
                    {
                        if prepare_consumed {
                            if let Some(obj) = early.as_object_mut() {
                                obj.insert("prepareConsumed".into(), serde_json::Value::Bool(true));
                            }
                        }
                        return Ok(early);
                    }
                    let mut guard = state.gpu.lock();
                    let runtime = guard.as_mut().ok_or_else(|| {
                        super::error::RenderCommandError::host(
                            "runtime-unavailable",
                            "host GPU unavailable".into(),
                            "gpu_preview_stream_present",
                            epoch,
                        )
                    })?;
                    let epoch = state.runtime_epoch_unchecked();
                    drain_windows_publications(&state, runtime).map_err(|error| {
                        super::error::RenderCommandError::host(
                            "publication-failed",
                            error,
                            "gpu_preview_stream_present",
                            epoch,
                        )
                    })?;
                    let mut presented = super::webview_transport::present_frame(
                        runtime,
                        epoch,
                        &stream_id,
                        &frame,
                        sequence,
                        &[],
                    )
                    .map_err(|error| match error {
                        super::webview_transport::PresentStreamError::Host(message) => {
                            super::error::RenderCommandError::host(
                                "gpu-failed",
                                message,
                                "gpu_preview_stream_present",
                                epoch,
                            )
                        }
                        super::webview_transport::PresentStreamError::Prepare(err) => {
                            super::error::RenderCommandError::prepare(
                                err,
                                "gpu_preview_stream_present",
                                epoch,
                            )
                        }
                        super::webview_transport::PresentStreamError::Render(err) => {
                            super::error::RenderCommandError::core(
                                err,
                                "gpu_preview_stream_present",
                                epoch,
                            )
                        }
                    })?;
                    if prepare_consumed {
                        if let Some(obj) = presented.as_object_mut() {
                            obj.insert("prepareConsumed".into(), serde_json::Value::Bool(true));
                        }
                    }
                    Ok(presented)
                })();
                let _ = sender.send(result);
            })
            .map_err(|error| {
                super::error::RenderCommandError::host(
                    "task-failed",
                    error.to_string(),
                    "gpu_preview_stream_present",
                    0,
                )
            })?;
        receiver.await.map_err(|error| {
            super::error::RenderCommandError::host(
                "task-failed",
                error.to_string(),
                "gpu_preview_stream_present",
                0,
            )
        })?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (
            window,
            state,
            stream_id,
            frame,
            sequence,
            prepare_submissions,
        );
        Err(super::error::RenderCommandError::host(
            "gpu-failed",
            "GPU preview streaming unavailable on this platform".into(),
            "gpu_preview_stream_present",
            0,
        ))
    }
}

#[tauri::command]
pub async fn gpu_preview_stream_close(
    window: tauri::WebviewWindow,
    stream_id: String,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .with_webview(move |_| {
                super::webview_transport::close(&stream_id);
                let _ = sender.send(());
            })
            .map_err(|e| e.to_string())?;
        receiver.await.map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (window, stream_id);
    Ok(())
}

#[tauri::command]
pub fn gpu_adapter_info(state: State<'_, RenderState>) -> Result<GpuAdapterInfoResponse, String> {
    let guard = state.gpu.lock();
    let rt = guard.as_ref().ok_or("GPU not initialized")?;
    let info = rt.context.adapter().get_info();
    Ok(GpuAdapterInfoResponse {
        name: info.name.clone(),
        backend: format!("{:?}", info.backend),
    })
}

#[tauri::command]
pub fn gpu_has_surface(state: State<'_, RenderState>) -> Result<bool, String> {
    let guard = state.gpu.lock();
    let rt = guard.as_ref().ok_or("GPU not initialized")?;
    Ok(rt.overlay.is_some())
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub fn gpu_position_surface(
    state: State<'_, RenderState>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let guard = state.gpu.lock();
    let rt = guard.as_ref().ok_or("GPU not initialized")?;
    let overlay = rt.overlay.as_ref().ok_or("No surface overlay")?;
    unsafe { overlay.set_position(x, y, width, height) };
    Ok(())
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub fn gpu_position_surface(
    _state: State<'_, RenderState>,
    _x: f64,
    _y: f64,
    _width: f64,
    _height: f64,
) -> Result<(), String> {
    Err("surface overlay not available on this platform".into())
}

#[cfg(target_os = "windows")]
pub fn render_frame_surface_with_state(
    state: &RenderState,
    frame: &FrameDescriptor,
) -> Result<(), String> {
    let mut guard = state.gpu.lock();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    #[cfg(target_os = "windows")]
    drain_windows_publications(state, rt)?;
    let overlay = rt.overlay.as_ref().ok_or("No surface overlay")?;
    rt.compositor
        .render_frame(
            &rt.context,
            RenderFrameOptions {
                frame,
                surface: overlay.surface(),
            },
        )
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub fn gpu_render_frame_surface(
    state: State<'_, RenderState>,
    frame: FrameDescriptor,
) -> Result<(), String> {
    render_frame_surface_with_state(&state, &frame)
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub fn gpu_render_frame_surface(_frame: FrameDescriptor) -> Result<(), String> {
    Err("surface overlay not available on this platform".into())
}

#[cfg(test)]
mod tests {
    use super::{
        rasterize_linear_gradient, rasterize_mask_shape, read_file_range, read_file_ranges,
        MediaRange, MAX_MEDIA_RANGES_COUNT,
    };
    use std::io::{Seek, Write};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_FILE_ID: AtomicU64 = AtomicU64::new(0);

    fn temp_file(bytes: &[u8]) -> std::fs::File {
        let id = NEXT_FILE_ID.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "rimecut-media-range-{}-{id}.bin",
            std::process::id()
        ));
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(0x0000_0001 | 0x0000_0002 | 0x0000_0004);
        }
        let mut file = options.open(&path).expect("create range fixture");
        file.write_all(bytes).expect("write range fixture");
        file.rewind().expect("rewind range fixture");
        std::fs::remove_file(path).expect("unlink range fixture");
        file
    }

    #[test]
    fn reads_the_exact_requested_range() {
        let file = temp_file(&[10, 20, 30, 40, 50, 60]);
        assert_eq!(read_file_range(&file, 1, 4).unwrap(), vec![20, 30, 40]);
    }

    #[test]
    fn rejects_ranges_past_end_of_file() {
        let file = temp_file(&[10, 20, 30]);
        let error = read_file_range(&file, 2, 4).unwrap_err();
        assert!(error.contains("exceeds source size 3"));
    }
    #[test]
    fn reads_exact_sparse_ranges_in_requested_order() {
        let file = temp_file(&[10, 20, 30, 40, 50, 60]);
        let ranges = vec![
            MediaRange { start: 4, end: 6 },
            MediaRange { start: 0, end: 0 },
            MediaRange { start: 1, end: 3 },
            MediaRange { start: 2, end: 5 },
        ];
        assert_eq!(
            read_file_ranges(&file, &ranges).unwrap(),
            vec![50, 60, 20, 30, 30, 40, 50]
        );
    }

    #[test]
    fn rejects_batch_ranges_exceeding_count_limit() {
        let file = temp_file(&[10, 20, 30]);
        let ranges = vec![MediaRange { start: 0, end: 1 }; MAX_MEDIA_RANGES_COUNT + 1];
        let error = read_file_ranges(&file, &ranges).unwrap_err();
        assert!(error.contains("exceeds 256 limit"));
    }

    #[test]
    fn rejects_batch_ranges_exceeding_total_byte_limit() {
        let file = temp_file(&[0u8; 100]);
        file.set_len(8 * 1024 * 1024 + 1)
            .expect("extend sparse range fixture");
        let ranges = vec![
            MediaRange {
                start: 0,
                end: 8 * 1024 * 1024 + 1,
            },
            MediaRange {
                start: 0,
                end: 8 * 1024 * 1024,
            },
        ];
        let error = read_file_ranges(&file, &ranges).unwrap_err();
        assert!(error.contains("exceeds 16777216 byte limit"));
    }

    #[test]
    fn rejects_batch_ranges_on_range_overflow_or_inverted() {
        let file = temp_file(&[10, 20, 30]);
        let inverted = vec![MediaRange { start: 3, end: 1 }];
        assert_eq!(
            read_file_ranges(&file, &inverted).unwrap_err(),
            "Media range end precedes start"
        );

        let overflow = vec![
            MediaRange {
                start: 0,
                end: u64::MAX,
            },
            MediaRange { start: 0, end: 2 },
        ];
        let err = read_file_ranges(&file, &overflow).unwrap_err();
        assert!(err.contains("exceeds source size 3"));
    }

    #[test]
    fn text_font_bytes_must_parse() {
        let result = super::cached_font(
            &crate::rendering::state::RenderState::new(),
            "fixture",
            "normal",
            "normal",
            Some(&[0, 1, 2, 3]),
        );
        let error = match result {
            Ok(_) => panic!("invalid fixture font must not parse"),
            Err(error) => error,
        };
        assert!(error.contains("font parse failed"));
    }

    #[test]
    fn linear_gradient_rasterizes_interpolated_endpoints() {
        let pixels =
            rasterize_linear_gradient(3, 1, 0.0, "#000000", "#ffffff").expect("rasterize gradient");
        assert_eq!(&pixels[0..4], &[0, 0, 0, 255]);
        assert_eq!(&pixels[4..8], &[128, 128, 128, 255]);
        assert_eq!(&pixels[8..12], &[255, 255, 255, 255]);
    }

    #[test]
    fn rectangle_mask_rasterizes_opaque_center_only() {
        let pixels =
            rasterize_mask_shape(5, 5, "rectangle", 2.0, 2.0, 2.0, 2.0).expect("rasterize mask");
        assert_eq!(
            &pixels[2 * 5 * 4 + 2 * 4..2 * 5 * 4 + 3 * 4],
            &[255, 255, 255, 255]
        );
        assert_eq!(&pixels[0..4], &[0, 0, 0, 0]);
    }

    #[test]
    fn expected_publication_texture_deserializes_camel_case() {
        let parsed: Vec<super::ExpectedPublicationTexture> = serde_json::from_str(
            r#"[{"textureId":"video:front:frame:0","width":3840,"height":1920}]"#,
        )
        .expect("parse expected publication textures");
        assert_eq!(
            parsed,
            vec![super::ExpectedPublicationTexture {
                texture_id: "video:front:frame:0".to_owned(),
                width: 3840,
                height: 1920,
            }]
        );
    }

    #[test]
    fn validate_expected_publication_textures_reports_missing_or_mismatched_dimensions() {
        let expected = vec![
            super::ExpectedPublicationTexture {
                texture_id: "video:front:frame:0".to_owned(),
                width: 3840,
                height: 1920,
            },
            super::ExpectedPublicationTexture {
                texture_id: "video:rear:frame:0".to_owned(),
                width: 3840,
                height: 1920,
            },
        ];
        super::validate_expected_publication_textures_with(&expected, |id, w, h| {
            (id == "video:front:frame:0" || id == "video:rear:frame:0") && w == 3840 && h == 1920
        })
        .expect("matching stereo textures pass");

        let error = super::validate_expected_publication_textures_with(&expected, |id, w, h| {
            id == "video:front:frame:0" && w == 3840 && h == 1920
        })
        .expect_err("missing rear texture must fail");
        assert!(error.contains("video:rear:frame:0"));
        assert!(error.contains("3840x1920"));
    }

    #[test]
    fn drain_native_publications_allows_empty_without_runtime_and_rejects_expected() {
        let state = crate::rendering::state::RenderState::new();
        super::drain_native_publications_inner(&state, None).expect("none stays no-op");
        super::drain_native_publications_inner(&state, Some(Vec::new()))
            .expect("empty stays no-op");

        #[cfg(target_os = "windows")]
        {
            let expected = vec![super::ExpectedPublicationTexture {
                texture_id: "video:front:frame:0".to_owned(),
                width: 1920,
                height: 1080,
            }];
            let error = super::drain_native_publications_inner(&state, Some(expected))
                .expect_err("expected textures without GPU runtime must fail on Windows");
            assert!(error.contains("GPU not initialized"));
        }
    }
}
