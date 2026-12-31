//! Native `native-codec` export driver.
//!
//! Rust owns the export schedule (`ExportPlan`/`ExportStep`), frame evaluation
//! (`rimecut_timeline::scene_frame`) and terminal state. This module only
//! materializes the resource requests the Rust frame builder returns and hands
//! the final descriptor to the loaded native codec through `export_feed_frame`.
//!
//! GPU ownership is deliberately single-device: every texture upload and every
//! `export_feed_frame` call targets the `RenderState` attached to the Tauri
//! shell. The native plugin receives that same device through the registry host
//! callbacks (`host_gpu_device`, `host_render_frame_to_gpu`); this driver never
//! creates a second `wgpu` context and never readbacks pixels.
//!
//! Native audio is supported only when the owning WebView binds a host PCM
//! bridge (`ExportAudioBridge`) AND the loaded native codec declares
//! `"audioMux": true` (`export_feed_audio_binary_v1`). The declared native-codec
//! ABI exposes `media_decode_frame` (video texture), `export_feed_frame`,
//! `export_finish`, `export_cancel` and the host-PCM transport
//! `export_feed_audio_binary_v1`; it declares no native audio-source decode
//! operation. When no host PCM bridge is bound or the native encoder does not
//! mux audio, a request with `includeAudio` is rejected before a sink is opened
//! and provider selection falls back to the public Web pipeline.
//!
//! `pool` destinations stay canonical in the request and result. The encoder
//! writes the finished bitstream into an app-owned, export-only staging file
//! (`<persistent_data_dir>/pool/<directory>/<key>`); the transport then reads
//! exactly those bytes through the existing media-range commands, commits them
//! to browser OPFS and releases the stage. Cancellation and failure remove only
//! that job's staged file.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use compositor::{FrameDescriptor, FrameItemDescriptor, LayerDescriptor};
use parking_lot::Mutex;
use rimecut_headless::{
    AsyncExportJobDriver, BoxedFuture, EngineError, EngineErrorCode, ExportJobRequest, ExportStep,
    ExportStepResult, MediaSourceDescriptor, MediaSourceKind, ProjectDocument,
};
use rimecut_timeline::scene_frame::{
    build_scene_frame, SceneFrameMedia, SceneFrameRequest, SceneFrameTexture,
};
use rimecut_timeline::{
    resolve_export_bitrate, resolve_export_codec, ExportBitrateRequest, ExportFrameRate,
    ExportPlan, ExportQuality, ExportVideoCodec,
};
use serde_json::{json, Map, Value};

use super::export_audio::ExportAudioBridge;
use super::export_frame::{ExportFrameBridge, PendingFrameTicket};
use crate::native_plugins::NativePluginRegistry;
use crate::rendering::state::RenderState;

const TICKS_PER_SECOND: i64 = 120_000;
/// Capability a native export would need to mix audio itself. The loaded codec
/// declares no such decode operation today (see the module comment).
pub(super) const NATIVE_AUDIO_SOURCE_CAPABILITY: &str = "runtime.media.audio.decode/v1";
const PUBLIC_WEB_FALLBACK: &str = "public-web";

/// The decoder advances exact GOP work in bounded packet-ring segments.
/// Pending is flow control; only that explicit result may retry the same
/// request. Match the native decode/preview five-second completion bound.
async fn decode_until_ready<F, Fut>(
    mut invoke: F,
    completion_bound: std::time::Duration,
) -> Result<Value, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let deadline = tokio::time::Instant::now() + completion_bound;
    loop {
        match invoke().await {
            Err(error) if error.contains("native-frame-pending:") => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(format!(
                        "native exact decode did not complete within {completion_bound:?}: {error}"
                    ));
                }
                if error.contains("filling the packet ring") {
                    tokio::task::yield_now().await;
                } else {
                    tokio::time::sleep_until(
                        (tokio::time::Instant::now() + std::time::Duration::from_millis(1))
                            .min(deadline),
                    )
                    .await;
                }
            }
            result => return result,
        }
    }
}

pub(super) async fn decode_native_export_frame(
    registry: &Arc<NativePluginRegistry>,
    render_state: &RenderState,
    media_id: &str,
    time_secs: f64,
    plugin_id: Option<&str>,
    sequential: Option<bool>,
) -> Result<Value, String> {
    let resolved_plugin_id = registry.resolve_codec_plugin_id(plugin_id)?;
    let drain = || -> Result<(), String> {
        #[cfg(target_os = "windows")]
        {
            let mut guard = render_state.gpu.lock();
            if let Some(runtime) = guard.as_mut() {
                crate::rendering::commands::drain_windows_publications(render_state, runtime)?;
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = render_state;
        Ok(())
    };
    let decoded = decode_until_ready(
        || async {
            let mut payload = json!({
                "mediaId": media_id,
                "timeSecs": time_secs,
                "exact": true,
            });
            if sequential == Some(true) {
                payload["sequential"] = json!(true);
            }
            let result = registry
                .invoke(&resolved_plugin_id, "media_decode_frame", payload)
                .await;
            if let Err(ref error) = result {
                if error.contains("native-frame-pending:") {
                    let _ = drain();
                }
            }
            result
        },
        std::time::Duration::from_secs(5),
    )
    .await?;
    drain()?;
    Ok(decoded)
}

/// Shared host state captured by the export factory. `native_registry` and
/// `render_state` are also the handles the headless runtime attaches/clears.
pub(super) struct NativeExportHost {
    registry: Arc<Mutex<Option<Arc<NativePluginRegistry>>>>,
    render_state: Arc<Mutex<Option<RenderState>>>,
    media_sources: Arc<Mutex<HashMap<String, MediaSourceDescriptor>>>,
    audio_bridge: Arc<ExportAudioBridge>,
    frame_bridge: Arc<ExportFrameBridge>,
    /// App-owned, export-only staging root. A `pool` destination is encoded
    /// here and then committed to browser OPFS by the transport; this is not a
    /// second media store.
    stage_root: Arc<Mutex<Option<std::path::PathBuf>>>,
}

impl NativeExportHost {
    pub(super) fn new() -> Self {
        Self {
            registry: Arc::new(Mutex::new(None)),
            render_state: Arc::new(Mutex::new(None)),
            media_sources: Arc::new(Mutex::new(HashMap::new())),
            audio_bridge: Arc::new(ExportAudioBridge::default()),
            frame_bridge: Arc::new(ExportFrameBridge::default()),
            stage_root: Arc::new(Mutex::new(None)),
        }
    }

    pub(super) fn audio_bridge(&self) -> Arc<ExportAudioBridge> {
        self.audio_bridge.clone()
    }

    pub(super) fn frame_bridge(&self) -> Arc<ExportFrameBridge> {
        self.frame_bridge.clone()
    }

    pub(super) fn attach_stage_root(&self, root: std::path::PathBuf) {
        *self.stage_root.lock() = Some(root);
    }

    pub(super) fn stage_root(&self) -> Option<std::path::PathBuf> {
        self.stage_root.lock().clone()
    }

    /// Immutable media-source snapshot for one session. Export jobs bind this
    /// snapshot when the factory runs, so a later `close_media` cannot change
    /// the input identity of a job that is already scheduled.
    pub(super) fn capture_session_sources(
        &self,
        session_id: &str,
    ) -> HashMap<String, MediaSourceDescriptor> {
        let prefix = format!("{session_id}:");
        self.media_sources
            .lock()
            .iter()
            .filter(|(key, _)| key.starts_with(&prefix))
            .map(|(key, source)| (key.clone(), source.clone()))
            .collect()
    }

    pub(super) fn registry(&self) -> Option<Arc<NativePluginRegistry>> {
        self.registry.lock().clone()
    }

    pub(super) fn render_state(&self) -> Option<RenderState> {
        self.render_state.lock().clone()
    }

    pub(super) fn media_source(&self, key: &str) -> Option<MediaSourceDescriptor> {
        self.media_sources.lock().get(key).cloned()
    }

    pub(super) fn attach_registry(&self, registry: Arc<NativePluginRegistry>) {
        *self.registry.lock() = Some(registry);
    }

    pub(super) fn attach_render_state(&self, state: RenderState) {
        *self.render_state.lock() = Some(state);
    }

    pub(super) fn remember_media(&self, key: String, source: MediaSourceDescriptor) {
        self.media_sources.lock().insert(key, source);
    }

    pub(super) fn update_media_metadata(
        &self,
        key: &str,
        metadata: serde_json::Map<String, Value>,
    ) {
        if let Some(source) = self.media_sources.lock().get_mut(key) {
            match source
                .telemetry
                .get_or_insert_with(|| Value::Object(Default::default()))
            {
                Value::Object(fields) => fields.extend(metadata),
                value => *value = Value::Object(metadata),
            }
        }
    }

    pub(super) fn forget_media(&self, key: &str) {
        self.media_sources.lock().remove(key);
    }

    pub(super) fn forget_session_media(&self, session_id: &str) {
        let prefix = format!("{session_id}:");
        self.media_sources
            .lock()
            .retain(|key, _| !key.starts_with(&prefix));
    }

    /// Shared fields for the `HeadlessRuntime` struct: attaching through the
    /// runtime updates the exact handles captured by already-built sessions.
    pub(super) fn registry_handle(&self) -> Arc<Mutex<Option<Arc<NativePluginRegistry>>>> {
        self.registry.clone()
    }

    pub(super) fn render_state_handle(&self) -> Arc<Mutex<Option<RenderState>>> {
        self.render_state.clone()
    }
}

/// Build the host factory consumed by `InMemoryEngineOptions`.
pub(super) fn factory(
    host: Arc<NativeExportHost>,
    native_provider_id: &'static str,
) -> rimecut_headless::ExportJobDriverFactory {
    Arc::new(move |request, plan, snapshot| {
        let requested_backend = request
            .encoder_config
            .as_ref()
            .and_then(|config| config.get("backend"))
            .and_then(Value::as_str);
        let strict_native = requested_backend.is_some_and(|backend| backend != "web");
        let enforce_backend_policy = |error: EngineError| -> EngineError {
            enforce_strict_native_policy(error, strict_native)
        };
        let host_audio_channels = host.audio_bridge.channels_for_job(&request.job_id);
        let mut raw_config = resolve_native_export_config_with_options(
            request,
            plan,
            snapshot,
            native_provider_id,
            host.stage_root().as_deref(),
            host_audio_channels,
            cfg!(target_os = "ios"),
        )
        .map_err(enforce_backend_policy)?;
        // Bind the session's media descriptors now. The host map is mutable
        // (`close_media`/`dispose` remove entries) but a submitted job must
        // keep the exact inputs the caller opened.
        let sources = host.capture_session_sources(&request.session_id);
        let registry = host.registry().ok_or_else(|| {
            enforce_backend_policy(provider_unavailable(
                "native export requires the loaded native codec plugin registry",
                "runtime.media.codec/v1",
                Some(&raw_config.provider_id),
            ))
        })?;
        let plugin_id = resolve_export_codec_target(&mut raw_config, strict_native, |requested| {
            registry.resolve_codec_target(requested)
        })?;
        let config = Arc::new(raw_config);
        if config.include_audio {
            if let Some(static_caps) = registry.static_capabilities(&plugin_id) {
                let encode = static_caps.get("encode");
                // Only reject static `audioMux: false` when the static descriptor
                // already advertises encode as available (e.g. Android). Platforms
                // that probe hardware MFT availability at runtime (Windows) keep
                // static `encode.available: false` and validate `audioMux` against
                // live `codec_capabilities` in `NativeExportIo::begin`.
                if encode
                    .and_then(|encode| encode.get("available"))
                    .and_then(Value::as_bool)
                    == Some(true)
                    && encode
                        .and_then(|encode| encode.get("audioMux"))
                        .and_then(Value::as_bool)
                        == Some(false)
                {
                    return Err(enforce_backend_policy(provider_unavailable(
                        "native codec does not support audio muxing",
                        "runtime.media.codec/v1",
                        Some(&config.provider_id),
                    )));
                }
            }
        }
        let render_state = host.render_state().ok_or_else(|| {
            enforce_backend_policy(provider_unavailable(
                "native export requires the shell RenderState to be attached",
                "runtime.gpu.device/v1",
                Some(&config.provider_id),
            ))
        })?;
        if render_state.gpu.lock().is_none() {
            return Err(enforce_backend_policy(provider_unavailable(
                "native export GPU has not been initialized",
                "runtime.gpu.device/v1",
                Some(&config.provider_id),
            )));
        }
        let io = Arc::new(NativeExportIo::new(
            config.clone(),
            sources,
            registry,
            plugin_id,
            render_state,
            host.audio_bridge(),
            host.frame_bridge(),
        ));
        Ok(Arc::new(NativeExportDriver::new(config, io)) as Arc<dyn AsyncExportJobDriver>)
    })
}

/// True when the driver refused a combination that the public Web pipeline can
/// complete. `HeadlessRuntime::export_start` uses this to atomically move the
/// session's codec and GPU selections to the public providers instead of
/// returning success for a silently degraded native export.
pub(super) fn is_public_web_fallback(error: &EngineError) -> bool {
    error.detail.get("fallback").and_then(Value::as_str) == Some(PUBLIC_WEB_FALLBACK)
}

/// Explicit `encoderConfig.backend === "native"` requests must fail closed
/// instead of silently falling back to the slow public WebCodecs pipeline.
fn enforce_strict_native_policy(mut error: EngineError, strict_native: bool) -> EngineError {
    if strict_native {
        error.detail.remove("fallback");
        error.detail.remove("preserveSessionProviders");
    }
    error
}

/// True when an explicit `backend: "web"` encode selection requested `public-web`
/// routing without mutating the session's live decode codec/GPU providers.
pub(super) fn should_preserve_session_providers(error: &EngineError) -> bool {
    error
        .detail
        .get("preserveSessionProviders")
        .and_then(Value::as_bool)
        == Some(true)
}

#[derive(Debug, Clone)]
pub(super) struct NativeExportConfig {
    pub request: ExportJobRequest,
    pub plan: ExportPlan,
    pub provider_id: String,
    pub scene_payload: Value,
    pub background: Option<Value>,
    pub media: HashMap<String, SceneFrameMedia>,
    pub media_is_video: HashMap<String, bool>,
    panoramic_media_ids: HashSet<String>,
    /// True when the user explicitly selected `encoderConfig.backend === "native"`;
    /// failures fail closed with diagnostics and never silently emit `public-web`.
    pub strict_native_backend: bool,
    /// True when the caller submitted the generic `"native"` selector instead of
    /// a concrete provider ID, allowing catalog resolution when the document is
    /// Web-selected.
    pub generic_native_request: bool,
    /// Precomputed once per job from the immutable scene snapshot so scenes that
    /// require host plugin preparation skip redundant Rust `build_scene_frame` work.
    pub uses_host_frame_preparation: bool,
    pub width: u32,
    pub height: u32,
    pub position_scale: f64,
    pub fps_numerator: u32,
    pub fps_denominator: u32,
    pub codec: String,
    pub bitrate: u64,
    pub include_audio: bool,
    pub audio_sample_rate: u32,
    pub audio_channels: u32,
    pub output_path: String,
    pub output_kind: MediaSourceKind,
    /// Root the pool staging path was resolved under. Present only for `Pool`.
    pub stage_root: Option<PathBuf>,
}

impl NativeExportConfig {
    fn fps_float(&self) -> f64 {
        if self.fps_denominator == 0 {
            return 0.0;
        }
        f64::from(self.fps_numerator) / f64::from(self.fps_denominator)
    }

    fn duration_secs(&self) -> f64 {
        let fps = self.fps_float();
        if fps <= 0.0 {
            0.0
        } else {
            self.plan.frame_count as f64 / fps
        }
    }
}

fn resolve_export_codec_target(
    config: &mut NativeExportConfig,
    strict_native: bool,
    mut resolve_target: impl FnMut(Option<&str>) -> Result<(String, String), String>,
) -> Result<String, EngineError> {
    if config.generic_native_request {
        if config.provider_id != "native" {
            if let Ok((resolved_provider_id, plugin_id)) = resolve_target(Some(&config.provider_id))
            {
                config.provider_id = resolved_provider_id;
                return Ok(plugin_id);
            }
        }
        return match resolve_target(None) {
            Ok((resolved_provider_id, plugin_id)) => {
                config.provider_id = resolved_provider_id;
                Ok(plugin_id)
            }
            Err(reason) => Err(enforce_strict_native_policy(
                provider_unavailable(&reason, "runtime.media.codec/v1", Some(&config.provider_id)),
                strict_native,
            )),
        };
    }

    resolve_target(Some(&config.provider_id))
        .map(|(resolved_provider_id, plugin_id)| {
            config.provider_id = resolved_provider_id;
            plugin_id
        })
        .map_err(|reason| {
            enforce_strict_native_policy(
                provider_unavailable(&reason, "runtime.media.codec/v1", Some(&config.provider_id)),
                strict_native,
            )
        })
}

/// Parse and validate everything the native sink needs from the immutable
/// request + document snapshot. Kept separate from the async driver so the
/// fallback decision is a pure, testable precondition.
#[cfg(test)]
pub(super) fn resolve_native_export_config(
    request: &ExportJobRequest,
    plan: &ExportPlan,
    snapshot: &Value,
    native_provider_id: &str,
    stage_root: Option<&Path>,
) -> Result<NativeExportConfig, EngineError> {
    resolve_native_export_config_with_options(
        request,
        plan,
        snapshot,
        native_provider_id,
        stage_root,
        None,
        false,
    )
}

pub(super) fn resolve_ios_photos_stage_path(stage_root: Option<&Path>, job_id: &str) -> PathBuf {
    let sanitized: String = job_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let stem = if sanitized.is_empty() {
        "export"
    } else {
        sanitized.as_str()
    };
    let base = stage_root
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    base.join("ios-photos").join(format!("{stem}.mp4"))
}

pub(super) fn resolve_native_export_config_with_options(
    request: &ExportJobRequest,
    plan: &ExportPlan,
    snapshot: &Value,
    native_provider_id: &str,
    stage_root: Option<&Path>,
    host_audio_channels: Option<u32>,
    is_ios: bool,
) -> Result<NativeExportConfig, EngineError> {
    let document: ProjectDocument = serde_json::from_value(snapshot.clone()).map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("invalid export document snapshot: {error}"),
        )
    })?;

    let config = request.encoder_config.as_ref().and_then(Value::as_object);
    let requested_backend = config
        .and_then(|config| config.get("backend"))
        .and_then(Value::as_str);
    if requested_backend == Some("web") {
        return Err(provider_unavailable(
            "export requested the public Web encoder backend",
            "runtime.media.codec/v1",
            Some(native_provider_id),
        )
        .with_detail("preserveSessionProviders", true));
    }
    let resolved_provider_id = match requested_backend {
        Some("native") => selected_provider(&document, "runtime.media.codec/v1")
            .filter(|id| *id != super::providers::WEB_CODEC_PROVIDER_ID)
            .unwrap_or("native"),
        Some(explicit_provider) => explicit_provider,
        None => {
            let codec_provider =
                selected_provider(&document, "runtime.media.codec/v1").ok_or_else(|| {
                    provider_unavailable(
                        "export codec provider is not selected",
                        "runtime.media.codec/v1",
                        None,
                    )
                })?;
            let gpu_provider =
                selected_provider(&document, "runtime.gpu.device/v1").ok_or_else(|| {
                    provider_unavailable(
                        "export GPU provider is not selected",
                        "runtime.gpu.device/v1",
                        None,
                    )
                })?;
            if codec_provider == super::providers::WEB_CODEC_PROVIDER_ID
                || gpu_provider == super::providers::WEB_GPU_PROVIDER_ID
                || codec_provider != gpu_provider
            {
                return Err(provider_unavailable(
                    "the selected codec/GPU provider pair is not a native runtime; the native driver cannot encode this request",
                    "runtime.media.codec/v1",
                    Some(native_provider_id),
                )
                .with_detail("codecProvider", codec_provider)
                .with_detail("gpuProvider", gpu_provider));
            }
            codec_provider
        }
    }
    .to_owned();
    let render_width = document
        .render_settings
        .as_ref()
        .map(|settings| settings.width)
        .filter(|width| *width > 0)
        .ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ExportFailed,
                "project renderSettings.width is required to resolve export dimensions",
            )
        })?;
    let render_height = document
        .render_settings
        .as_ref()
        .map(|settings| settings.height)
        .filter(|height| *height > 0)
        .ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ExportFailed,
                "project renderSettings.height is required to resolve export dimensions",
            )
        })?;

    let (width, height) = export_dimensions(config, render_width, render_height)?;
    let position_scale = f64::from(width) / f64::from(render_width);
    let (fps_numerator, fps_denominator) = config
        .and_then(|config| config.get("fps"))
        .and_then(Value::as_object)
        .and_then(|fps| {
            Some((
                json_u32(fps.get("numerator"))?,
                json_u32(fps.get("denominator"))?,
            ))
        })
        .unwrap_or((
            document.timeline.frame_rate_numerator,
            document.timeline.frame_rate_denominator,
        ));
    if fps_numerator == 0 || fps_denominator == 0 {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "export fps must contain positive numerator and denominator",
        ));
    }

    let format = config
        .and_then(|config| config.get("format"))
        .and_then(Value::as_str)
        .unwrap_or("mp4");
    let codec = match config
        .and_then(|config| config.get("codec"))
        .and_then(Value::as_str)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("h264") => "h264".to_owned(),
        Some("hevc") => "hevc".to_owned(),
        Some(other) => {
            return Err(EngineError::new(
                EngineErrorCode::HostUnsupported,
                format!("native export codec {other:?} is not supported"),
            )
            .with_detail("fallback", PUBLIC_WEB_FALLBACK));
        }
        None => match resolve_export_codec(format) {
            Some("hevc") => "hevc".to_owned(),
            Some(_) => "h264".to_owned(),
            None => {
                return Err(EngineError::new(
                    EngineErrorCode::HostUnsupported,
                    format!("native export container {format:?} is not supported"),
                )
                .with_detail("fallback", PUBLIC_WEB_FALLBACK));
            }
        },
    };
    let quality = config
        .and_then(|config| config.get("quality"))
        .and_then(Value::as_str)
        .unwrap_or("balanced");
    let bitrate = config
        .and_then(|config| json_u64(config.get("bitrate")))
        .unwrap_or_else(|| {
            // The native driver names the codec `h264`; the shared ladder uses
            // the web vocabulary (`avc`). Unknown quality labels default to
            // `balanced`, matching the previous driver behavior.
            resolve_export_bitrate(&ExportBitrateRequest {
                codec: if codec == "hevc" {
                    ExportVideoCodec::Hevc
                } else {
                    ExportVideoCodec::Avc
                },
                quality: match quality {
                    "efficient" => ExportQuality::Efficient,
                    "high" => ExportQuality::High,
                    _ => ExportQuality::Balanced,
                },
                width: f64::from(width),
                height: f64::from(height),
                fps: ExportFrameRate {
                    numerator: fps_numerator,
                    denominator: fps_denominator,
                },
            })
        });
    if bitrate == 0 {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "native export bitrate must be nonzero",
        ));
    }
    if bitrate > u64::from(u32::MAX) {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "native export bitrate exceeds the 32-bit codec protocol limit",
        ));
    }

    let include_audio = config
        .and_then(|config| config.get("includeAudio"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let audio_sample_rate = config
        .and_then(|config| json_u32(config.get("audioSampleRate")))
        .unwrap_or(document.timeline.sample_rate);
    let has_audio_steps = include_audio || !rimecut_timeline::export_audio_windows(plan).is_empty();
    let audio_channels = if has_audio_steps {
        let Some(bound_channels) = host_audio_channels else {
            return Err(missing_native_audio_source());
        };
        bound_channels
    } else {
        config
            .and_then(|config| json_u32(config.get("audioChannels")))
            .unwrap_or(document.timeline.channels)
    };

    let scene = document
        .scenes
        .iter()
        .find(|scene| scene.scene_id == request.scene_id)
        .ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ExportFailed,
                format!("scene not found: {}", request.scene_id),
            )
        })?;

    let (output_path, output_kind, output_stage_root) = match request.destination.kind {
        MediaSourceKind::ContentUri if is_ios => {
            // On iOS, ContentUri denotes saving the finished MP4 into the
            // Photos library via `export_save_to_photos`. AVAssetWriter
            // requires a local filesystem `.mp4` staging path first.
            let path = resolve_ios_photos_stage_path(stage_root, &request.job_id);
            (
                path.to_string_lossy().into_owned(),
                MediaSourceKind::ContentUri,
                stage_root.map(Path::to_path_buf),
            )
        }
        MediaSourceKind::AppContainerPath => {
            let locator = request.destination.locator.trim();
            if locator.is_empty() {
                return Err(EngineError::new(
                    EngineErrorCode::HostUnsupported,
                    "native export destination locator is empty",
                )
                .with_detail("fallback", PUBLIC_WEB_FALLBACK));
            }
            (
                locator.to_owned(),
                MediaSourceKind::AppContainerPath,
                stage_root.map(Path::to_path_buf),
            )
        }
        MediaSourceKind::NativePath | MediaSourceKind::ContentUri => {
            let locator = request.destination.locator.trim();
            if locator.is_empty() {
                return Err(EngineError::new(
                    EngineErrorCode::HostUnsupported,
                    "native export destination locator is empty",
                )
                .with_detail("fallback", PUBLIC_WEB_FALLBACK));
            }
            (locator.to_owned(), request.destination.kind, None)
        }
        MediaSourceKind::Pool => {
            // The canonical destination stays `pool`; the encoder writes into
            // the app-owned staging root and the transport commits the exact
            // finished bytes to browser OPFS afterwards.
            let root = stage_root.ok_or_else(|| {
                provider_unavailable(
                    "native export has no app-owned pool staging root attached",
                    POOL_STORAGE_CAPABILITY,
                    Some(native_provider_id),
                )
            })?;
            let path = resolve_pool_stage_path(root, &request.destination.locator)?;
            (
                path.to_string_lossy().into_owned(),
                MediaSourceKind::Pool,
                Some(root.to_path_buf()),
            )
        }
        MediaSourceKind::RemoteUrl => {
            return Err(EngineError::new(
                EngineErrorCode::HostUnsupported,
                "native export cannot write to a remote URL destination",
            )
            .with_detail("destinationKind", format!("{:?}", request.destination.kind))
            .with_detail("fallback", PUBLIC_WEB_FALLBACK));
        }
    };

    let (media, media_is_video) = document_scene_media(&document, render_width, render_height);
    let panoramic_media_ids = document_panoramic_media_ids(&document);

    // The shared export plan already yields absolute scene ticks and
    // output-relative PTS, so this offset is never re-applied to a scheduled
    // frame. It only proves the request range is representable in media time.
    let start_ticks = i64::try_from(
        (i128::from(request.start_us) * i128::from(TICKS_PER_SECOND) + 500_000) / 1_000_000,
    )
    .map_err(|_| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            "export start time exceeds the media-time range",
        )
    })?;
    if start_ticks < 0 {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "export start time must be nonnegative",
        ));
    }

    let background = document
        .render_settings
        .as_ref()
        .map(|settings| settings.background.clone());
    let uses_host_frame_preparation = scene_requires_host_frame_preparation(
        &scene.payload,
        background.as_ref(),
        &panoramic_media_ids,
    );

    Ok(NativeExportConfig {
        request: request.clone(),
        plan: plan.clone(),
        provider_id: resolved_provider_id,
        scene_payload: scene.payload.clone(),
        background,
        media,
        media_is_video,
        panoramic_media_ids,
        strict_native_backend: requested_backend.is_some_and(|backend| backend != "web"),
        generic_native_request: requested_backend == Some("native"),
        uses_host_frame_preparation,
        width,
        height,
        position_scale,
        fps_numerator,
        fps_denominator,
        codec,
        bitrate,
        include_audio: has_audio_steps,
        audio_sample_rate,
        audio_channels,
        output_path,
        output_kind,
        stage_root: output_stage_root,
    })
}

/// Media IDs carrying panoramic projection or stitching metadata in the bound document.
pub(super) fn document_panoramic_media_ids(document: &ProjectDocument) -> HashSet<String> {
    document
        .media
        .iter()
        .filter(|reference| {
            let metadata = &reference.metadata["panoramic"];
            matches!(
                metadata
                    .get("projection")
                    .or_else(|| metadata.get("type"))
                    .and_then(Value::as_str),
                Some("fisheye" | "equirectangular")
            ) || metadata["needsStitching"].as_bool() == Some(true)
                || metadata["sourceDevice"]
                    .as_str()
                    .is_some_and(|device| !device.is_empty())
        })
        .map(|reference| reference.media_id.clone())
        .collect()
}

/// Media dimensions/rotation the scene builder needs, derived from the bound
/// document. Missing metadata falls back to the canvas size; video kinds come
/// from the document's own media type so preview and export agree.
pub(super) fn document_scene_media(
    document: &ProjectDocument,
    render_width: u32,
    render_height: u32,
) -> (HashMap<String, SceneFrameMedia>, HashMap<String, bool>) {
    let mut media = HashMap::new();
    let mut media_is_video = HashMap::new();
    for reference in &document.media {
        let Some(metadata) = reference.metadata.as_object() else {
            continue;
        };
        let rotation = metadata
            .get("rotation")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let entry = match (
            json_u32(metadata.get("width")).filter(|&width| width > 0),
            json_u32(metadata.get("height")).filter(|&height| height > 0),
        ) {
            (Some(media_width), Some(media_height)) => SceneFrameMedia::from_portable_metadata(
                media_width,
                media_height,
                rotation,
                metadata.get("dimensionSpace").and_then(Value::as_str),
            ),
            (maybe_width, maybe_height) => SceneFrameMedia {
                width: maybe_width.unwrap_or(render_width).max(1),
                height: maybe_height.unwrap_or(render_height).max(1),
                rotation,
            },
        };
        media.insert(reference.media_id.clone(), entry);
        media_is_video.insert(
            reference.media_id.clone(),
            metadata.get("type").and_then(Value::as_str) == Some("video"),
        );
    }
    (media, media_is_video)
}

fn selected_provider<'a>(document: &'a ProjectDocument, capability: &str) -> Option<&'a str> {
    document
        .providers
        .get(capability)
        .map(|selection| selection.provider_id.as_str())
}

fn provider_unavailable(message: &str, capability: &str, selected: Option<&str>) -> EngineError {
    let mut error = EngineError::new(EngineErrorCode::ProviderUnavailable, message)
        .with_detail("capability", capability)
        .with_detail("fallback", PUBLIC_WEB_FALLBACK);
    if let Some(selected) = selected {
        error = error.with_detail("selectedProvider", selected);
    }
    error
}

fn missing_native_audio_source() -> EngineError {
    EngineError::new(
        EngineErrorCode::ProviderUnavailable,
        "native export cannot produce audio: no native audio-source decode operation is declared; export_feed_audio_binary_v1 accepts host-decoded PCM only",
    )
    .with_detail("capability", NATIVE_AUDIO_SOURCE_CAPABILITY)
    .with_detail("declaredOperations", json!(["export_feed_audio_binary_v1"]))
    .with_detail("requiredInput", "host-decoded PCM")
    .with_detail("fallback", PUBLIC_WEB_FALLBACK)
}

fn export_dimensions(
    config: Option<&Map<String, Value>>,
    render_width: u32,
    render_height: u32,
) -> Result<(u32, u32), EngineError> {
    if let (Some(width), Some(height)) = (
        config.and_then(|config| json_u32(config.get("width"))),
        config.and_then(|config| json_u32(config.get("height"))),
    ) {
        if width == 0 || height == 0 {
            return Err(EngineError::new(
                EngineErrorCode::ExportFailed,
                "explicit export width and height must be positive",
            ));
        }
        return Ok((width, height));
    }
    let resolution_height = config
        .and_then(|config| json_u32(config.get("resolutionHeight")))
        .unwrap_or(render_height)
        .max(2);
    let resolved =
        rimecut_timeline::resolve_export_dimensions(&rimecut_timeline::ExportDimensionsRequest {
            resolution_height,
            render_width,
            render_height,
        });
    Ok((resolved.width, resolved.height))
}

fn json_u32(value: Option<&Value>) -> Option<u32> {
    let value = value?;
    value
        .as_u64()
        .or_else(|| {
            value
                .as_f64()
                .filter(|value| value.is_finite() && *value >= 0.0)
                .map(|value| value as u64)
        })
        .and_then(|value| u32::try_from(value).ok())
}

fn json_u64(value: Option<&Value>) -> Option<u64> {
    let value = value?;
    value.as_u64().or_else(|| {
        value
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 0.0)
            .map(|value| value as u64)
    })
}

/// Capability an attached native export staging root stands for. The root is
/// export-only: committed output still lives in the browser OPFS pool.
const POOL_STORAGE_CAPABILITY: &str = "runtime.storage.pool/v1";

fn invalid_pool_locator(locator: &str, reason: &str) -> EngineError {
    EngineError::new(
        EngineErrorCode::ExportFailed,
        format!("pool export locator {locator:?} is invalid: {reason}"),
    )
    .with_detail("destinationKind", "pool")
    .with_detail("locator", locator.to_owned())
}

fn validate_pool_component(component: &str) -> Result<(), &'static str> {
    if component.is_empty() {
        return Err("empty path component");
    }
    if component == "." || component == ".." {
        return Err("relative path component");
    }
    if component
        .chars()
        .any(|character| matches!(character, '/' | '\\' | ':' | '\0'))
    {
        return Err(
            "path separators, drive prefixes and stream suffixes are not allowed in a component",
        );
    }
    // Windows silently strips these, which would make the staged path differ
    // from the committed pool key.
    if component.ends_with(' ') || component.ends_with('.') {
        return Err("trailing space or dot would be normalized by the filesystem");
    }
    Ok(())
}

/// Resolve a canonical pool locator (`<directory>/<key>`) to the app-owned
/// staging path the native encoder writes. The `OPFSAdapter(directory).set(key)`
/// contract has exactly one directory level and one key, so anything else is
/// rejected instead of being reinterpreted.
pub(super) fn resolve_pool_stage_path(root: &Path, locator: &str) -> Result<PathBuf, EngineError> {
    if locator.is_empty() {
        return Err(invalid_pool_locator(locator, "locator is empty"));
    }
    if locator.trim() != locator {
        return Err(invalid_pool_locator(
            locator,
            "locator must not have surrounding whitespace",
        ));
    }
    let components: Vec<&str> = locator.split('/').collect();
    if components.len() != 2 {
        return Err(invalid_pool_locator(
            locator,
            "expected exactly `<directory>/<key>`",
        ));
    }
    for component in &components {
        validate_pool_component(component)
            .map_err(|reason| invalid_pool_locator(locator, reason))?;
    }
    Ok(root.join(components[0]).join(components[1]))
}

/// Prove the staged file really lives under the attached root after the
/// directory exists. Lexical validation already rejected traversal; this also
/// rejects a symlinked directory that escapes the app-owned root.
fn verify_stage_containment(root: &Path, path: &Path) -> Result<(), EngineError> {
    let root = root.canonicalize().map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("native export staging root is not accessible: {error}"),
        )
        .with_detail("stageRoot", root.to_string_lossy().into_owned())
    })?;
    let parent = path.parent().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            "native export staging path has no parent directory",
        )
    })?;
    let parent = parent.canonicalize().map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("native export staging directory is not accessible: {error}"),
        )
        .with_detail("stageRoot", root.to_string_lossy().into_owned())
    })?;
    if !parent.starts_with(&root) {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "native export staging path escapes the app-owned staging root",
        )
        .with_detail("stageRoot", root.to_string_lossy().into_owned())
        .with_detail("stagePath", path.to_string_lossy().into_owned()));
    }
    Ok(())
}

/// Remove only one job's staged output. Missing files are already clean.
fn remove_stage_file(path: &Path) {
    let _ = std::fs::remove_file(path);
}

/// Host IO boundary. The real implementation talks to the native codec and the
/// shared `RenderState`; tests substitute a sink that writes a real file so
/// cancellation/failure/output-length behavior is exercised without a GPU.
pub(super) trait NativeExportSink: Send + Sync {
    fn begin<'a>(&'a self, config: &'a NativeExportConfig) -> BoxedFuture<'a, ()>;
    fn feed<'a>(&'a self, frame: &'a FrameDescriptor, timestamp_secs: f64) -> BoxedFuture<'a, ()>;
    fn feed_audio<'a>(
        &'a self,
        _start_sample: u64,
        _sample_count: u64,
        _sample_rate: u32,
    ) -> BoxedFuture<'a, ()> {
        Box::pin(async move { Err(missing_native_audio_source()) })
    }
    /// Returns the byte length reported by the encoder, when the ABI can
    /// report one (Android content URIs). `None` means finalize must stat the
    /// actual output path.
    fn finish<'a>(&'a self) -> BoxedFuture<'a, Option<u64>>;
    fn cancel<'a>(&'a self) -> BoxedFuture<'a, ()>;
    fn materialize<'a>(
        &'a self,
        textures: &'a [SceneFrameTexture],
        frame: &'a mut FrameDescriptor,
    ) -> BoxedFuture<'a, ()>;
    fn supports_host_frame_preparation(&self) -> bool {
        false
    }
    fn prefetch_host_frame<'a>(
        &'a self,
        _index: i64,
        _ticks: i64,
        _pts_us: i64,
    ) -> BoxedFuture<'a, ()> {
        Box::pin(async move { Ok(()) })
    }
    fn prepare_host_frame<'a>(
        &'a self,
        _index: i64,
        _ticks: i64,
        _pts_us: i64,
    ) -> BoxedFuture<'a, FrameDescriptor> {
        Box::pin(async move {
            Err(EngineError::new(
                EngineErrorCode::HostUnsupported,
                "native export host frame bridge is not bound",
            )
            .with_detail("fallback", PUBLIC_WEB_FALLBACK))
        })
    }
    fn release<'a>(&'a self) -> BoxedFuture<'a, ()>;
}

/// Textures a single `materialize` call touched. `cacheable` ids stay in the
/// compositor texture store because another frame at the same revision will
/// reuse them; `ephemeral` ids are nested-scene outputs that only exist for
/// this frame and are released as soon as the frame is submitted.
#[derive(Default)]
pub(super) struct MaterializeReport {
    pub(super) cacheable: Vec<String>,
    pub(super) ephemeral: Vec<String>,
    pub(super) media_occurrences: HashSet<String>,
}

#[derive(Clone)]
pub(super) enum NativeCodecClient {
    Registry {
        registry: Arc<NativePluginRegistry>,
        plugin_id: String,
    },
    #[cfg(test)]
    Test(Arc<dyn Fn(&str, Value) -> Result<Value, String> + Send + Sync>),
}

impl NativeCodecClient {
    async fn invoke(&self, command: &str, payload: Value) -> Result<Value, String> {
        match self {
            Self::Registry {
                registry,
                plugin_id,
            } => registry.invoke(plugin_id, command, payload).await,
            #[cfg(test)]
            Self::Test(handler) => handler(command, payload),
        }
    }

    async fn invoke_export_feed_frame(
        &self,
        frame: &FrameDescriptor,
        timestamp_secs: f64,
    ) -> Result<(), String> {
        match self {
            Self::Registry {
                registry,
                plugin_id,
            } => {
                registry
                    .invoke_export_feed_frame(plugin_id, frame, timestamp_secs)
                    .await
            }
            #[cfg(test)]
            Self::Test(handler) => {
                let frame_value = serde_json::to_value(frame).map_err(|error| error.to_string())?;
                handler(
                    "export_feed_frame",
                    json!({ "frame": frame_value, "timestampSecs": timestamp_secs }),
                )
                .map(|_| ())
            }
        }
    }

    async fn invoke_binary(&self, command: &str, payload: &[u8]) -> Result<Vec<u8>, String> {
        match self {
            Self::Registry {
                registry,
                plugin_id,
            } => {
                registry
                    .invoke_binary(
                        plugin_id,
                        command,
                        rimecut_plugin_api::NATIVE_BINARY_PAYLOAD_ABI_VERSION,
                        payload,
                    )
                    .await
            }
            #[cfg(test)]
            Self::Test(handler) => handler(
                command,
                json!({
                    "byteLength": payload.len(),
                    "magic": std::str::from_utf8(payload.get(..4).unwrap_or_default()).unwrap_or_default(),
                }),
            )
            .map(|_| Vec::new()),
        }
    }
}

/// Where a materializer resolves a session media descriptor.
///
/// Render sessions follow the live host map (they own it for the session's
/// lifetime). Export jobs bind a [`MediaSourceCatalog::Captured`] snapshot the
/// moment the factory runs, so `close_media`/`dispose` cannot change the input
/// identity of an already submitted job.
pub(super) enum MediaSourceCatalog {
    Live(Arc<NativeExportHost>),
    Captured(HashMap<String, MediaSourceDescriptor>),
}

impl MediaSourceCatalog {
    fn get(&self, key: &str) -> Option<MediaSourceDescriptor> {
        match self {
            Self::Live(host) => host.media_source(key),
            Self::Captured(sources) => sources.get(key).cloned(),
        }
    }
}

#[derive(Clone, Debug)]
struct OpenedNativeMedia {
    native_id: String,
    frame_rate: Option<time::FrameRate>,
    last_decode_time: Option<f64>,
}

fn quantize_export_decode_time(raw_time_secs: f64, frame_rate: Option<time::FrameRate>) -> f64 {
    if let Some(fps) = frame_rate {
        if let Some(policy) = time::native_frame_policy(raw_time_secs, fps, None, None) {
            return policy.quantized_time_seconds;
        }
    }
    raw_time_secs.max(0.0)
}

/// Session-scoped materializer shared by the export sink and the native
/// preview driver. It owns only work that is independent of the export
/// schedule: media decoders (one per occurrence for the lifetime of the
/// session/job), uploaded texture recipes and nested-scene compositing. Every
/// upload and render targets the single attached `RenderState`.
pub(super) struct NativeResourceMaterializer {
    sources: MediaSourceCatalog,
    codec: NativeCodecClient,
    render_state: RenderState,
    session_id: String,
    role: &'static str,
    decoder_prefix: String,
    media_is_video: HashMap<String, bool>,
    opened_media: Mutex<HashMap<String, OpenedNativeMedia>>,
    decoded_textures: Mutex<HashMap<String, HashSet<String>>>,
    uploaded: Mutex<HashMap<String, String>>,
}

impl NativeResourceMaterializer {
    pub(super) fn new(
        sources: MediaSourceCatalog,
        registry: Arc<NativePluginRegistry>,
        plugin_id: String,
        render_state: RenderState,
        session_id: impl Into<String>,
        media_is_video: HashMap<String, bool>,
        decoder_prefix: impl Into<String>,
        role: &'static str,
    ) -> Self {
        Self::with_codec(
            sources,
            NativeCodecClient::Registry {
                registry,
                plugin_id,
            },
            render_state,
            session_id,
            media_is_video,
            decoder_prefix,
            role,
        )
    }

    pub(super) fn with_codec(
        sources: MediaSourceCatalog,
        codec: NativeCodecClient,
        render_state: RenderState,
        session_id: impl Into<String>,
        media_is_video: HashMap<String, bool>,
        decoder_prefix: impl Into<String>,
        role: &'static str,
    ) -> Self {
        Self {
            sources,
            codec,
            render_state,
            session_id: session_id.into(),
            role,
            decoder_prefix: decoder_prefix.into(),
            media_is_video,
            opened_media: Mutex::new(HashMap::new()),
            decoded_textures: Mutex::new(HashMap::new()),
            uploaded: Mutex::new(HashMap::new()),
        }
    }

    fn render_state(&self) -> &RenderState {
        &self.render_state
    }

    fn media_key(&self, media_id: &str) -> String {
        format!("{}:{}", self.session_id, media_id)
    }

    /// Owner-qualified texture-store key for a frame-scoped resource id.
    /// Render sessions and export jobs share one `RenderState`, so unqualified
    /// authored ids would collide across owners.
    fn owned_id(&self, id: &str) -> String {
        owner_texture_id(&self.decoder_prefix, id)
    }

    async fn open_media_for(
        &self,
        media_id: &str,
        occurrence_id: &str,
    ) -> Result<(String, OpenedNativeMedia), EngineError> {
        let occurrence_key = format!("{occurrence_id}@{media_id}");
        if let Some(opened) = self.opened_media.lock().get(&occurrence_key).cloned() {
            return Ok((occurrence_key, opened));
        }
        let source = self.sources.get(&self.media_key(media_id)).ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::MediaSourceUnreadable,
                format!(
                    "{} media {media_id} has no opened host source; open it before rendering",
                    self.role
                ),
            )
            .with_detail("mediaId", media_id)
            .with_detail("occurrenceId", occurrence_id)
        })?;
        if matches!(
            source.kind,
            MediaSourceKind::Pool | MediaSourceKind::RemoteUrl
        ) {
            return Err(EngineError::new(
                EngineErrorCode::MediaSourceUnreadable,
                format!("native {} cannot decode {:?} media {media_id}; only host-resolvable paths and content URIs are supported", self.role, source.kind),
            )
            .with_detail("mediaId", media_id)
            .with_detail("fallback", PUBLIC_WEB_FALLBACK));
        }
        let native_id = format!("{}:{occurrence_key}", self.decoder_prefix);
        let info = self
            .codec
            .invoke(
                "media_open",
                json!({
                    "mediaId": native_id,
                    "path": source.locator,
                    "inputFd": null,
                    "inputOffset": null,
                    "inputLength": null,
                }),
            )
            .await
            .map_err(|error| {
                EngineError::new(
                    EngineErrorCode::MediaSourceUnreadable,
                    format!(
                        "native {} media open failed for {media_id}: {error}",
                        self.role
                    ),
                )
                .with_detail("mediaId", media_id)
            })?;
        let frame_rate = info
            .get("frameRate")
            .and_then(Value::as_f64)
            .and_then(|fps| time::FrameRate::from_media_fps(fps).ok());
        let opened = OpenedNativeMedia {
            native_id,
            frame_rate,
            last_decode_time: None,
        };
        self.opened_media
            .lock()
            .insert(occurrence_key.clone(), opened.clone());
        Ok((occurrence_key, opened))
    }

    fn drain_pending_publications(&self) -> Result<(), EngineError> {
        #[cfg(target_os = "windows")]
        {
            let mut guard = self.render_state.gpu.lock();
            if let Some(runtime) = guard.as_mut() {
                crate::rendering::commands::drain_windows_publications(&self.render_state, runtime)
                    .map_err(|error| {
                        EngineError::new(
                            EngineErrorCode::ProviderRuntimeError,
                            format!("native {} publication drain failed: {error}", self.role),
                        )
                    })?;
            }
        }
        Ok(())
    }

    async fn decode_texture(
        &self,
        texture: &SceneFrameTexture,
    ) -> Result<(String, String), EngineError> {
        let media_id = texture.media_id.as_deref().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::HostUnsupported,
                format!(
                    "native {} texture {} is missing its mediaId",
                    self.role, texture.id
                ),
            )
            .with_detail("textureId", texture.id.clone())
        })?;
        let (occurrence_key, opened) = self
            .open_media_for(media_id, &texture.occurrence_id)
            .await?;
        let source_ticks = decoded_source_ticks(texture)?;
        let raw_time_secs = source_ticks / TICKS_PER_SECOND as f64;
        let time_secs = quantize_export_decode_time(raw_time_secs, opened.frame_rate);
        let sequential = self.role == "export"
            && opened
                .last_decode_time
                .is_some_and(|previous| time_secs + 1e-6 >= previous);
        let native_id = opened.native_id;
        let decoded = decode_until_ready(
            || {
                let mut payload = json!({
                    "mediaId": native_id,
                    "timeSecs": time_secs,
                    "exact": true,
                });
                if sequential {
                    payload["sequential"] = json!(true);
                }
                self.codec.invoke("media_decode_frame", payload)
            },
            std::time::Duration::from_secs(5),
        )
        .await
        .map_err(|error| {
            EngineError::new(
                EngineErrorCode::ProviderRuntimeError,
                format!(
                    "native {} decode failed for {}: {error}",
                    self.role, texture.id
                ),
            )
            .with_detail("textureId", texture.id.clone())
            .with_detail("mediaId", media_id.to_owned())
        })?;
        if let Some(entry) = self.opened_media.lock().get_mut(&occurrence_key) {
            entry.last_decode_time = Some(time_secs);
        }
        let texture_id = decoded
            .get("textureId")
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderRuntimeError,
                    format!(
                        "native {} decode returned no texture id for {}",
                        self.role, texture.id
                    ),
                )
                .with_detail("textureId", texture.id.clone())
            })?;
        self.decoded_textures
            .lock()
            .entry(occurrence_key.clone())
            .or_default()
            .insert(texture_id.clone());
        self.drain_pending_publications()?;
        Ok((occurrence_key, texture_id))
    }

    fn load_image(&self, texture: &SceneFrameTexture, upload_id: &str) -> Result<(), EngineError> {
        let media_id = texture.media_id.as_deref().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::HostUnsupported,
                format!(
                    "native {} image texture {} is missing its mediaId",
                    self.role, texture.id
                ),
            )
            .with_detail("textureId", texture.id.clone())
        })?;
        let source = self.sources.get(&self.media_key(media_id)).ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::MediaSourceUnreadable,
                format!(
                    "native {} image {media_id} has no opened host source",
                    self.role
                ),
            )
            .with_detail("mediaId", media_id)
        })?;
        match source.kind {
            MediaSourceKind::NativePath | MediaSourceKind::AppContainerPath => {
                let signature = format!("image:{}:{:?}", source.locator, source.kind);
                if self
                    .uploaded
                    .lock()
                    .get(upload_id)
                    .is_some_and(|current| current == &signature)
                {
                    return Ok(());
                }
                crate::rendering::commands::load_image_texture(
                    &self.render_state,
                    upload_id.to_owned(),
                    source.locator,
                )
                .map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ProviderRuntimeError,
                        format!(
                            "native {} image load failed for {media_id}: {error}",
                            self.role
                        ),
                    )
                    .with_detail("mediaId", media_id)
                })?;
                self.uploaded.lock().insert(upload_id.to_owned(), signature);
                Ok(())
            }
            MediaSourceKind::ContentUri => Err(EngineError::new(
                EngineErrorCode::HostUnsupported,
                format!(
                    "native {} has no image decoder for content URI media {media_id}",
                    self.role
                ),
            )
            .with_detail("mediaId", media_id)
            .with_detail("fallback", PUBLIC_WEB_FALLBACK)),
            MediaSourceKind::Pool | MediaSourceKind::RemoteUrl => Err(EngineError::new(
                EngineErrorCode::MediaSourceUnreadable,
                format!(
                    "native {} cannot read pool/remote image {media_id}",
                    self.role
                ),
            )
            .with_detail("mediaId", media_id)),
        }
    }

    fn upload_recipe(
        &self,
        texture: &SceneFrameTexture,
        upload_id: &str,
        recipe: &Map<String, Value>,
    ) -> Result<(), EngineError> {
        let kind = recipe
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or(texture.kind.as_str());
        let failure = |error: String| {
            EngineError::new(
                EngineErrorCode::ProviderRuntimeError,
                format!("native {} recipe {} failed: {error}", self.role, texture.id),
            )
            .with_detail("textureId", texture.id.clone())
        };
        match kind {
            "solid-color" => {
                let color = recipe
                    .get("color")
                    .and_then(Value::as_str)
                    .ok_or_else(|| failure("solid-color recipe is missing color".into()))?;
                crate::rendering::commands::upload_solid_color_texture(
                    &self.render_state,
                    upload_id.to_owned(),
                    color,
                    texture.width,
                    texture.height,
                )
                .map_err(failure)
            }
            "linear-gradient" => {
                let angle = recipe
                    .get("angleDegrees")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0) as f32;
                let start = recipe
                    .get("startColor")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        failure("linear-gradient recipe is missing startColor".into())
                    })?;
                let end = recipe
                    .get("endColor")
                    .and_then(Value::as_str)
                    .ok_or_else(|| failure("linear-gradient recipe is missing endColor".into()))?;
                crate::rendering::commands::upload_linear_gradient_texture(
                    &self.render_state,
                    upload_id.to_owned(),
                    texture.width,
                    texture.height,
                    angle,
                    start,
                    end,
                )
                .map_err(failure)
            }
            "mask-shape" => {
                let shape = recipe
                    .get("shape")
                    .and_then(Value::as_str)
                    .ok_or_else(|| failure("mask-shape recipe is missing shape".into()))?;
                if shape == "pixelmask" || recipe.contains_key("matteTextureId") {
                    return Err(EngineError::new(
                        EngineErrorCode::HostUnsupported,
                        format!(
                            "native {} cannot materialize pixel-mask matte for {} without a provider-supplied matte texture",
                            self.role, texture.id
                        ),
                    )
                    .with_detail("textureId", texture.id.clone())
                    .with_detail("capability", "mask-pixelmask")
                    .with_detail("fallback", PUBLIC_WEB_FALLBACK));
                }
                let mut normalized = recipe.clone();
                if !normalized.contains_key("maskWidth") {
                    if let Some(value) = normalized.get("width").cloned() {
                        normalized.insert("maskWidth".into(), value);
                    }
                }
                if !normalized.contains_key("maskHeight") {
                    if let Some(value) = normalized.get("height").cloned() {
                        normalized.insert("maskHeight".into(), value);
                    }
                }
                normalized.insert("width".into(), Value::from(texture.width));
                normalized.insert("height".into(), Value::from(texture.height));
                let recipe_json = serde_json::to_string(&normalized).map_err(|error| {
                    failure(format!("mask-shape recipe encode failed: {error}"))
                })?;
                crate::rendering::commands::upload_mask_recipe_texture(
                    &self.render_state,
                    upload_id.to_owned(),
                    &recipe_json,
                    None,
                )
                .map_err(failure)
            }
            "graphic" | "css-background" => {
                let recipe_json = serde_json::to_string(recipe)
                    .map_err(|error| failure(format!("{kind} recipe encode failed: {error}")))?;
                crate::rendering::commands::upload_recipe_texture(
                    &self.render_state,
                    upload_id.to_owned(),
                    &recipe_json,
                )
                .map_err(failure)
            }
            "text" => {
                let recipe_json = text_recipe_json(texture, recipe)?;
                crate::rendering::commands::upload_recipe_texture(
                    &self.render_state,
                    upload_id.to_owned(),
                    &recipe_json,
                )
                .map_err(failure)
            }
            other => Err(EngineError::new(
                EngineErrorCode::HostUnsupported,
                format!(
                    "native {} does not implement texture recipe kind {other:?}",
                    self.role
                ),
            )
            .with_detail("textureId", texture.id.clone())
            .with_detail("fallback", PUBLIC_WEB_FALLBACK)),
        }
    }

    /// Render a fully materialized nested frame on the already-attached
    /// compositor device and publish it under the parent texture id. The
    /// resulting texture participates in the normal release lifecycle.
    fn render_scene_texture(
        &self,
        texture: &SceneFrameTexture,
        upload_id: &str,
        frame: &FrameDescriptor,
    ) -> Result<(), EngineError> {
        let mut guard = self.render_state.gpu.lock();
        let runtime = guard.as_mut().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ProviderUnavailable,
                format!(
                    "native {} scene texture requires the initialized GPU runtime",
                    self.role
                ),
            )
        })?;
        #[cfg(target_os = "windows")]
        crate::rendering::commands::drain_windows_publications(&self.render_state, runtime)
            .map_err(|error| {
                EngineError::new(
                    EngineErrorCode::RenderFailed,
                    format!(
                        "native {} nested scene publication drain failed for {}: {error}",
                        self.role, texture.id
                    ),
                )
                .with_detail("textureId", texture.id.clone())
            })?;
        let rendered = runtime
            .compositor
            .render_frame_to_texture(&runtime.context, frame)
            .map_err(|error| {
                EngineError::new(
                    EngineErrorCode::RenderFailed,
                    format!(
                        "native {} nested scene render failed for {}: {error}",
                        self.role, texture.id
                    ),
                )
                .with_detail("textureId", texture.id.clone())
            })?;
        runtime.compositor.upsert_texture(
            upload_id.to_owned(),
            rendered,
            frame.width,
            frame.height,
        );
        drop(guard);
        self.uploaded
            .lock()
            .insert(upload_id.to_owned(), "scene".to_owned());
        Ok(())
    }

    /// Materialize `textures` for `frame` and record what this call touched.
    /// Callers that return the frame to an owner retain `cacheable` entries
    /// until the session/job ends; `ephemeral` nested outputs are released as
    /// soon as the composited result is submitted.
    pub(super) fn materialize_into<'a>(
        &'a self,
        textures: &'a [SceneFrameTexture],
        frame: &'a mut FrameDescriptor,
        report: &'a mut MaterializeReport,
    ) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let mut aliases: HashMap<String, String> = HashMap::new();
            for texture in textures {
                // Canonical template offscreen resource: Rust already supplied
                // the nested output with exact full-path IDs. Materialize its
                // child requests on this same device, render the child frame
                // offscreen, and publish it under the parent texture id. No
                // geometry/timing math happens here; the parent layer
                // transform is owned by Rust.
                if let Some(child) = texture.scene.as_ref() {
                    reject_visual_diagnostics(&child.diagnostics)?;
                    let mut child_frame = child.frame.clone();
                    self.materialize_into(&child.textures, &mut child_frame, report)
                        .await?;
                    let owned_id = self.owned_id(&texture.id);
                    self.render_scene_texture(texture, &owned_id, &child_frame)?;
                    report.ephemeral.push(owned_id.clone());
                    aliases.insert(texture.id.clone(), owned_id);
                    continue;
                }
                if texture.kind == "pixelmask" {
                    return Err(EngineError::new(
                        EngineErrorCode::HostUnsupported,
                        format!(
                            "native {} cannot load provider pixel-mask matte {}",
                            self.role, texture.id
                        ),
                    )
                    .with_detail("textureId", texture.id.clone())
                    .with_detail("capability", "mask-pixelmask")
                    .with_detail("fallback", PUBLIC_WEB_FALLBACK));
                }
                if texture.kind == "scene" {
                    return Err(EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!(
                            "scene texture {} has no nested SceneFrameOutput",
                            texture.id
                        ),
                    )
                    .with_detail("textureId", texture.id.clone())
                    .with_detail("occurrenceId", texture.occurrence_id.clone()));
                }
                if let Some(recipe) = texture.recipe.as_ref().and_then(Value::as_object) {
                    let kind = recipe
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or(texture.kind.as_str());
                    if matches!(
                        kind,
                        "solid-color"
                            | "linear-gradient"
                            | "mask-shape"
                            | "text"
                            | "graphic"
                            | "css-background"
                    ) {
                        let owned_id = self.owned_id(&texture.id);
                        let signature = format!(
                            "recipe:{}x{}:{}",
                            texture.width,
                            texture.height,
                            serde_json::to_string(recipe).unwrap_or_default()
                        );
                        let needs_upload = self
                            .uploaded
                            .lock()
                            .get(&owned_id)
                            .map(|current| current != &signature)
                            .unwrap_or(true);
                        if needs_upload {
                            self.upload_recipe(texture, &owned_id, recipe)?;
                            self.uploaded.lock().insert(owned_id.clone(), signature);
                        }
                        report.cacheable.push(owned_id.clone());
                        aliases.insert(texture.id.clone(), owned_id);
                        continue;
                    }
                }
                let is_video = texture.kind == "video"
                    || texture
                        .media_id
                        .as_ref()
                        .and_then(|media_id| self.media_is_video.get(media_id))
                        .copied()
                        .unwrap_or(false);
                if is_video {
                    let (occurrence_key, native_texture_id) = self.decode_texture(texture).await?;
                    report.media_occurrences.insert(occurrence_key);
                    aliases.insert(texture.id.clone(), native_texture_id);
                } else if texture.media_id.is_some() {
                    let owned_id = self.owned_id(&texture.id);
                    self.load_image(texture, &owned_id)?;
                    report.cacheable.push(owned_id.clone());
                    aliases.insert(texture.id.clone(), owned_id);
                } else {
                    return Err(EngineError::new(
                        EngineErrorCode::HostUnsupported,
                        format!(
                            "native {} cannot materialize texture {} ({}) without a recipe or media source",
                            self.role, texture.id, texture.kind
                        ),
                    )
                    .with_detail("textureId", texture.id.clone())
                    .with_detail("occurrenceId", texture.occurrence_id.clone())
                    .with_detail("fallback", PUBLIC_WEB_FALLBACK));
                }
            }
            rewrite_texture_ids(frame, &aliases);
            Ok(())
        })
    }

    /// Release specific texture-store entries (nested outputs, cache purge).
    pub(super) fn release_ids(&self, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        self.render_state
            .release_textures(ids.iter().map(String::as_str));
        let mut uploaded = self.uploaded.lock();
        for id in ids {
            uploaded.remove(id);
        }
    }

    /// Drop cached uploads that the latest frame no longer references. This
    /// keeps session-scoped resources bounded by the active scene instead of
    /// accumulating one texture per historical element.
    pub(super) fn purge_unused(&self, keep: &std::collections::HashSet<String>) {
        let stale: Vec<String> = self
            .uploaded
            .lock()
            .keys()
            .filter(|id| !keep.contains(*id))
            .cloned()
            .collect();
        self.release_ids(&stale);
    }

    pub(super) fn release_textures(&self) {
        let uploaded: Vec<String> = self.uploaded.lock().drain().map(|(id, _)| id).collect();
        if uploaded.is_empty() {
            return;
        }
        self.render_state
            .release_textures(uploaded.iter().map(String::as_str));
    }

    /// Close decoders and release GPU video textures for clip occurrences no
    /// longer referenced by the current export frame, keeping hardware decoder
    /// sessions and VRAM bounded across multi-cut timelines.
    pub(super) async fn purge_unused_media(&self, keep: &HashSet<String>) {
        let stale: Vec<(String, String)> = {
            let mut opened = self.opened_media.lock();
            let keys: Vec<String> = opened
                .keys()
                .filter(|key| !keep.contains(*key))
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|key| opened.remove(&key).map(|entry| (key, entry.native_id)))
                .collect()
        };
        self.close_media_entries(stale).await;
    }

    async fn close_media_entries(&self, entries: Vec<(String, String)>) {
        if entries.is_empty() {
            return;
        }
        let mut texture_ids = Vec::new();
        {
            let mut decoded = self.decoded_textures.lock();
            for (occurrence_key, _) in &entries {
                if let Some(ids) = decoded.remove(occurrence_key) {
                    texture_ids.extend(ids);
                }
            }
        }
        if !texture_ids.is_empty() {
            self.render_state
                .release_textures(texture_ids.iter().map(String::as_str));
        }
        for (_, native_id) in entries {
            let _ = self
                .codec
                .invoke("media_close", json!({ "mediaId": native_id }))
                .await;
        }
    }

    pub(super) async fn try_close_open_media(&self) -> Result<(), EngineError> {
        let entries: Vec<(String, OpenedNativeMedia)> = self.opened_media.lock().drain().collect();
        let mut texture_ids = Vec::new();
        {
            let mut decoded = self.decoded_textures.lock();
            for (occurrence_key, _) in &entries {
                if let Some(ids) = decoded.remove(occurrence_key) {
                    texture_ids.extend(ids);
                }
            }
        }
        if !texture_ids.is_empty() {
            self.render_state
                .release_textures(texture_ids.iter().map(String::as_str));
        }
        let mut first_error: Option<EngineError> = None;
        for (occurrence_key, opened) in entries {
            let native_id = opened.native_id.clone();
            if let Err(error) = self
                .codec
                .invoke("media_close", json!({ "mediaId": native_id }))
                .await
            {
                self.opened_media
                    .lock()
                    .entry(occurrence_key)
                    .or_insert(opened);
                let err = EngineError::new(
                    EngineErrorCode::ProviderRuntimeError,
                    format!("native media close failed: {error}"),
                )
                .with_detail("mediaId", native_id);
                first_error.get_or_insert(err);
            }
        }
        let remaining_textures: Vec<String> = self
            .decoded_textures
            .lock()
            .drain()
            .flat_map(|(_, ids)| ids)
            .collect();
        if !remaining_textures.is_empty() {
            self.render_state
                .release_textures(remaining_textures.iter().map(String::as_str));
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub(super) async fn close_open_media(&self) {
        let _ = self.try_close_open_media().await;
        self.opened_media.lock().clear();
    }
}

/// Decode time for a materialized video texture, in source ticks.
///
/// Rust resolve deliberately emits fractional source ticks for retimed
/// positions, so the value crosses this boundary as an f64. Falling back to
/// the timeline `localTime` would silently decode an untrimmed, unmapped
/// sample.
fn decoded_source_ticks(texture: &SceneFrameTexture) -> Result<f64, EngineError> {
    let invalid = |message: String, raw: Option<&Value>| {
        let mut error = EngineError::new(EngineErrorCode::HostMessageInvalid, message)
            .with_detail("textureId", texture.id.clone())
            .with_detail("occurrenceId", texture.occurrence_id.clone());
        if let Some(raw) = raw {
            error = error.with_detail("sourceTime", raw.clone());
        }
        error
    };
    match texture.source_time.as_ref() {
        Some(Value::Number(number)) => number
            .as_f64()
            .filter(|ticks| ticks.is_finite())
            .ok_or_else(|| {
                invalid(
                    format!(
                        "native video texture {} has a non-finite sourceTime; refusing to decode the timeline time",
                        texture.id
                    ),
                    texture.source_time.as_ref(),
                )
            }),
        Some(other) => Err(invalid(
            format!(
                "native video texture {} has a non-numeric sourceTime; refusing to decode the timeline time",
                texture.id
            ),
            Some(other),
        )),
        None => Err(invalid(
            format!(
                "native video texture {} is missing its sourceTime; refusing to decode the timeline time",
                texture.id
            ),
            None,
        )),
    }
}

/// Qualify a frame-scoped resource id with the materializer that owns it.
///
/// Every materializer uploads into the one attached `RenderState`, so authored
/// frame ids are only unique inside a frame. Owners (render sessions and
/// export jobs) namespace them explicitly.
fn owner_texture_id(owner: &str, id: &str) -> String {
    format!("{owner}::{id}")
}

/// Encode a text texture recipe for the shared rasterizer.
///
/// The shared rasterizer owns background, decoration, text animation and
/// animation timing, so the complete authored recipe crosses this boundary;
/// narrowing it to the legacy fixed-font fields would rasterize plain static
/// text. Geometry comes from the materialized texture.
fn text_recipe_json(
    texture: &SceneFrameTexture,
    recipe: &Map<String, Value>,
) -> Result<String, EngineError> {
    let mut complete = recipe.clone();
    complete.insert("kind".into(), Value::from("text"));
    complete.insert("width".into(), Value::from(texture.width));
    complete.insert("height".into(), Value::from(texture.height));
    serde_json::to_string(&complete).map_err(|error| {
        EngineError::new(
            EngineErrorCode::ProviderRuntimeError,
            format!("native text recipe encode failed: {error}"),
        )
        .with_detail("textureId", texture.id.clone())
    })
}

/// Export-sink adapter: the codec lifecycle stays here, while all resource
/// materialization is delegated to the shared session-scoped materializer.
struct NativeExportIo {
    config: Arc<NativeExportConfig>,
    resources: NativeResourceMaterializer,
    codec: NativeCodecClient,
    audio_bridge: Option<Arc<ExportAudioBridge>>,
    frame_bridge: Option<Arc<ExportFrameBridge>>,
    encoder_started: AtomicBool,
    atomic_output: Mutex<Option<super::export_output::AtomicFileOutput>>,
    frame_textures: Mutex<HashSet<String>>,
    frame_media_occurrences: Mutex<HashSet<String>>,
    portable_textures: Mutex<HashSet<String>>,
    frame_portable_textures: Mutex<HashSet<String>>,
    prefetched_host_frame: tokio::sync::Mutex<
        Option<(
            i64,
            i64,
            i64,
            PendingFrameTicket<super::PortablePreparedFrame>,
        )>,
    >,
}

impl NativeExportIo {
    fn new(
        config: Arc<NativeExportConfig>,
        sources: HashMap<String, MediaSourceDescriptor>,
        registry: Arc<NativePluginRegistry>,
        plugin_id: String,
        render_state: RenderState,
        audio_bridge: Arc<ExportAudioBridge>,
        frame_bridge: Arc<ExportFrameBridge>,
    ) -> Self {
        Self::with_codec_and_bridges(
            config,
            sources,
            NativeCodecClient::Registry {
                registry,
                plugin_id,
            },
            render_state,
            Some(audio_bridge),
            Some(frame_bridge),
        )
    }

    #[cfg(test)]
    fn with_codec(
        config: Arc<NativeExportConfig>,
        sources: HashMap<String, MediaSourceDescriptor>,
        codec: NativeCodecClient,
        render_state: RenderState,
    ) -> Self {
        Self::with_codec_and_bridges(config, sources, codec, render_state, None, None)
    }

    #[cfg(test)]
    fn with_codec_and_audio(
        config: Arc<NativeExportConfig>,
        sources: HashMap<String, MediaSourceDescriptor>,
        codec: NativeCodecClient,
        render_state: RenderState,
        audio_bridge: Option<Arc<ExportAudioBridge>>,
    ) -> Self {
        Self::with_codec_and_bridges(config, sources, codec, render_state, audio_bridge, None)
    }

    fn with_codec_and_bridges(
        config: Arc<NativeExportConfig>,
        sources: HashMap<String, MediaSourceDescriptor>,
        codec: NativeCodecClient,
        render_state: RenderState,
        audio_bridge: Option<Arc<ExportAudioBridge>>,
        frame_bridge: Option<Arc<ExportFrameBridge>>,
    ) -> Self {
        let resources = NativeResourceMaterializer::with_codec(
            MediaSourceCatalog::Captured(sources),
            codec.clone(),
            render_state,
            config.request.session_id.clone(),
            config.media_is_video.clone(),
            format!("export:{}", config.request.job_id),
            "export",
        );
        Self {
            config,
            resources,
            codec,
            audio_bridge,
            frame_bridge,
            encoder_started: AtomicBool::new(false),
            atomic_output: Mutex::new(None),
            frame_textures: Mutex::new(HashSet::new()),
            frame_media_occurrences: Mutex::new(HashSet::new()),
            portable_textures: Mutex::new(HashSet::new()),
            frame_portable_textures: Mutex::new(HashSet::new()),
            prefetched_host_frame: tokio::sync::Mutex::new(None),
        }
    }

    fn release_portable_textures(&self) {
        let ids: Vec<String> = self.portable_textures.lock().drain().collect();
        self.frame_portable_textures.lock().clear();
        if !ids.is_empty() {
            self.resources
                .render_state()
                .release_textures(ids.iter().map(String::as_str));
        }
    }

    fn purge_unused_portable_textures(&self) {
        let keep = self.frame_portable_textures.lock().clone();
        let stale: Vec<String> = {
            let mut uploaded = self.portable_textures.lock();
            let stale: Vec<String> = uploaded
                .iter()
                .filter(|id| !keep.contains(*id))
                .cloned()
                .collect();
            for id in &stale {
                uploaded.remove(id);
            }
            stale
        };
        if !stale.is_empty() {
            self.resources
                .render_state()
                .release_textures(stale.iter().map(String::as_str));
        }
    }

    fn release_textures(&self) {
        self.resources.release_textures();
        self.release_portable_textures();
    }

    async fn close_open_media(&self) {
        self.resources.close_open_media().await;
    }

    fn has_local_stage_file(&self) -> bool {
        self.config.output_kind == MediaSourceKind::Pool
            || (self.config.output_kind == MediaSourceKind::AppContainerPath
                && self
                    .config
                    .stage_root
                    .as_deref()
                    .is_some_and(|root| Path::new(&self.config.output_path).starts_with(root)))
            || (cfg!(target_os = "ios")
                && self.config.output_kind == MediaSourceKind::ContentUri
                && !self.config.output_path.starts_with("content://"))
    }

    fn uses_atomic_local_output(&self) -> bool {
        matches!(
            self.config.output_kind,
            MediaSourceKind::NativePath | MediaSourceKind::AppContainerPath
        )
    }

    /// Prepare the app-owned staging file before the codec opens it. Only this
    /// job's path is touched: the parent directory is shared with other jobs
    /// of the same pool directory.
    fn prepare_stage_output(&self) -> Result<(), EngineError> {
        if !self.has_local_stage_file() {
            return Ok(());
        }
        let path = Path::new(&self.config.output_path);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!("native export cannot create its staging directory: {error}"),
                )
                .with_detail("stagePath", self.config.output_path.clone())
            })?;
            if self.config.output_kind == MediaSourceKind::Pool {
                if let Some(root) = self.config.stage_root.as_deref() {
                    verify_stage_containment(root, path)?;
                }
            }
        }
        // A retried job id must not observe bytes from the previous attempt.
        remove_stage_file(path);
        Ok(())
    }

    fn discard_stage_output(&self) {
        if self.has_local_stage_file() {
            remove_stage_file(Path::new(&self.config.output_path));
        }
    }
}

impl NativeExportSink for NativeExportIo {
    fn begin<'a>(&'a self, config: &'a NativeExportConfig) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let capabilities = self
                .codec
                .invoke("codec_capabilities", Value::Null)
                .await
                .map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ProviderUnavailable,
                        format!("native codec did not report capabilities: {error}"),
                    )
                    .with_detail("capability", "runtime.media.codec/v1")
                    .with_detail("fallback", PUBLIC_WEB_FALLBACK)
                })?;
            let encode = capabilities.get("encode").ok_or_else(|| {
                EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    "native codec capability report has no encode section",
                )
                .with_detail("capability", "runtime.media.codec/v1")
                .with_detail("fallback", PUBLIC_WEB_FALLBACK)
            })?;
            if encode.get("available").and_then(Value::as_bool) != Some(true) {
                return Err(EngineError::new(
                    EngineErrorCode::ProviderUnavailable,
                    "native codec reports encode unavailable",
                )
                .with_detail("capability", "runtime.media.codec/v1")
                .with_detail("fallback", PUBLIC_WEB_FALLBACK));
            }
            let codecs = encode
                .get("codecs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if !codecs
                .iter()
                .any(|codec| codec.as_str() == Some(config.codec.as_str()))
            {
                return Err(EngineError::new(
                    EngineErrorCode::HostUnsupported,
                    format!("native codec does not declare {} encoding", config.codec),
                )
                .with_detail("codec", config.codec.clone())
                .with_detail("declared", Value::Array(codecs))
                .with_detail("fallback", PUBLIC_WEB_FALLBACK));
            }
            let containers = encode
                .get("containers")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if !containers
                .iter()
                .any(|container| container.as_str() == Some("mp4"))
            {
                return Err(EngineError::new(
                    EngineErrorCode::HostUnsupported,
                    "native codec does not declare the mp4 container",
                )
                .with_detail("fallback", PUBLIC_WEB_FALLBACK));
            }
            if let Some(dim) = encode
                .get("maxDimensions")
                .and_then(|dims| dims.get(config.codec.as_str()))
            {
                let max_w = json_u32(dim.get("width"));
                let max_h = json_u32(dim.get("height"));
                if let (Some(max_w), Some(max_h)) = (max_w, max_h) {
                    if config.width > max_w || config.height > max_h {
                        return Err(EngineError::new(
                            EngineErrorCode::HostUnsupported,
                            format!(
                                "native {} encoder supports at most {}x{}, requested {}x{}",
                                config.codec, max_w, max_h, config.width, config.height
                            ),
                        )
                        .with_detail("codec", config.codec.clone())
                        .with_detail("maxWidth", max_w)
                        .with_detail("maxHeight", max_h)
                        .with_detail("width", config.width)
                        .with_detail("height", config.height));
                    }
                }
            }
            if config.include_audio {
                if self.audio_bridge.is_none() {
                    return Err(missing_native_audio_source());
                }
                if encode.get("audioMux").and_then(Value::as_bool) != Some(true) {
                    return Err(provider_unavailable(
                        "native codec does not support audio muxing",
                        "runtime.media.codec/v1",
                        Some(&config.provider_id),
                    ));
                }
            }
            self.prepare_stage_output()?;
            let mut atomic_guard = if self.uses_atomic_local_output() {
                Some(
                    super::export_output::AtomicFileOutput::prepare(
                        Path::new(&config.output_path),
                        &config.request.job_id,
                    )
                    .map_err(|error| {
                        EngineError::new(
                            EngineErrorCode::ExportFailed,
                            format!("native export cannot prepare atomic output: {error}"),
                        )
                        .with_detail("outputPath", config.output_path.clone())
                    })?,
                )
            } else {
                None
            };
            let encoder_output_path = atomic_guard
                .as_ref()
                .map(|atomic| atomic.temp_path().to_string_lossy().into_owned())
                .unwrap_or_else(|| config.output_path.clone());
            if let Err(error) = self
                .codec
                .invoke(
                    "export_begin",
                    json!({
                        "config": {
                            "outputPath": encoder_output_path,
                            "width": config.width,
                            "height": config.height,
                            "frameRate": config.fps_float(),
                            "codec": config.codec,
                            "bitrate": config.bitrate,
                            "durationSecs": config.duration_secs(),
                            "includeAudio": config.include_audio,
                            "audioSampleRate": config.audio_sample_rate,
                            "audioChannels": config.audio_channels,
                        }
                    }),
                )
                .await
            {
                if let Some(mut atomic) = atomic_guard.take() {
                    atomic.abort();
                }
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!("native export begin failed: {error}"),
                )
                .with_detail("outputPath", config.output_path.clone()));
            }
            *self.atomic_output.lock() = atomic_guard;
            self.encoder_started.store(true, Ordering::Release);
            Ok(())
        })
    }

    fn feed<'a>(&'a self, frame: &'a FrameDescriptor, timestamp_secs: f64) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.codec
                .invoke_export_feed_frame(frame, timestamp_secs)
                .await
                .map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("native export feed failed: {error}"),
                    )
                    .with_detail("timestampSecs", timestamp_secs)
                })?;
            // After the codec has consumed this frame, only the current
            // frame's uploads and active media decoders are still needed.
            // Pruning both bounds GPU memory and hardware decoder sessions for
            // long multi-cut exports.
            let keep = self.frame_textures.lock().clone();
            self.resources.purge_unused(&keep);
            self.purge_unused_portable_textures();
            let keep_media = self.frame_media_occurrences.lock().clone();
            self.resources.purge_unused_media(&keep_media).await;
            Ok(())
        })
    }

    fn feed_audio<'a>(
        &'a self,
        start_sample: u64,
        sample_count: u64,
        sample_rate: u32,
    ) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let Some(bridge) = self.audio_bridge.as_ref() else {
                return Err(missing_native_audio_source());
            };
            let packet = bridge
                .request_window(
                    &self.config.request.session_id,
                    &self.config.request.job_id,
                    start_sample,
                    sample_count,
                    sample_rate,
                )
                .await?;
            self.codec
                .invoke_binary("export_feed_audio_binary_v1", &packet)
                .await
                .map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("native export audio feed failed: {error}"),
                    )
                    .with_detail("startSample", start_sample)
                    .with_detail("sampleCount", sample_count)
                })?;
            Ok(())
        })
    }

    fn finish<'a>(&'a self) -> BoxedFuture<'a, Option<u64>> {
        Box::pin(async move {
            let output = match self.codec.invoke("export_finish", json!({})).await {
                Ok(output) => output,
                Err(error) => {
                    self.encoder_started.store(false, Ordering::Release);
                    if let Some(mut atomic) = self.atomic_output.lock().take() {
                        atomic.abort();
                    }
                    return Err(EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("native export finish failed: {error}"),
                    ));
                }
            };
            self.encoder_started.store(false, Ordering::Release);
            let mut reported_bytes = output.get("byteLength").and_then(Value::as_u64);
            if let Some(mut atomic) = self.atomic_output.lock().take() {
                let committed_len = atomic.commit().map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("native export output commit failed: {error}"),
                    )
                    .with_detail("outputPath", self.config.output_path.clone())
                })?;
                if reported_bytes.is_none() {
                    reported_bytes = Some(committed_len);
                }
            }
            #[cfg(target_os = "ios")]
            {
                // Only a content-URI destination is a photo-library output.
                // A pool destination is staged bytes the transport commits;
                // saving the stage to Photos would claim an output the caller
                // never asked for.
                if self.config.output_kind == MediaSourceKind::ContentUri {
                    let staged_len = std::fs::metadata(&self.config.output_path)
                        .ok()
                        .map(|meta| meta.len());
                    let save_result = self
                        .codec
                        .invoke(
                            "export_save_to_photos",
                            json!({ "path": self.config.output_path }),
                        )
                        .await;
                    remove_stage_file(Path::new(&self.config.output_path));
                    save_result.map_err(|error| {
                        EngineError::new(
                            EngineErrorCode::ExportFailed,
                            format!("native export photo-library save failed: {error}"),
                        )
                    })?;
                    if reported_bytes.is_none() {
                        reported_bytes = staged_len;
                    }
                }
            }
            self.frame_textures.lock().clear();
            self.frame_media_occurrences.lock().clear();
            *self.prefetched_host_frame.lock().await = None;
            self.release_textures();
            self.close_open_media().await;
            Ok(reported_bytes)
        })
    }

    fn cancel<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            *self.prefetched_host_frame.lock().await = None;
            let cancellation = if self.encoder_started.swap(false, Ordering::AcqRel) {
                // The codec removes its partial output on cancel.
                self.codec
                    .invoke("export_cancel", json!({}))
                    .await
                    .map(|_| ())
                    .map_err(|error| {
                        EngineError::new(
                            EngineErrorCode::ExportFailed,
                            format!("native export cancel failed: {error}"),
                        )
                    })
            } else {
                Ok(())
            };
            if let Some(mut atomic) = self.atomic_output.lock().take() {
                atomic.abort();
            }
            // Cancellation owns only this job's staged file; a sibling job in
            // the same pool directory keeps its bytes.
            self.discard_stage_output();
            self.frame_textures.lock().clear();
            self.frame_media_occurrences.lock().clear();
            self.release_textures();
            self.close_open_media().await;
            cancellation
        })
    }

    fn materialize<'a>(
        &'a self,
        textures: &'a [SceneFrameTexture],
        frame: &'a mut FrameDescriptor,
    ) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            // Export keeps only the current frame's uploads and active media
            // decoders, releasing every remaining id in finish/cancel.
            let mut report = MaterializeReport::default();
            self.resources
                .materialize_into(textures, frame, &mut report)
                .await?;
            let mut keep: HashSet<String> = report.cacheable.into_iter().collect();
            keep.extend(report.ephemeral);
            *self.frame_textures.lock() = keep;
            *self.frame_media_occurrences.lock() = report.media_occurrences;
            self.frame_portable_textures.lock().clear();
            Ok(())
        })
    }

    fn supports_host_frame_preparation(&self) -> bool {
        self.frame_bridge
            .as_ref()
            .is_some_and(|bridge| bridge.is_bound(&self.config.request.job_id))
    }

    fn prefetch_host_frame<'a>(
        &'a self,
        index: i64,
        ticks: i64,
        pts_us: i64,
    ) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let Some(bridge) = self.frame_bridge.as_ref() else {
                return Ok(());
            };
            let mut slot = self.prefetched_host_frame.lock().await;
            if slot.is_some() {
                return Ok(());
            }
            let ticket = bridge
                .dispatch_frame(
                    &self.config.request.session_id,
                    &self.config.request.job_id,
                    index,
                    ticks,
                    pts_us,
                    self.config.width,
                    self.config.height,
                    self.config.position_scale,
                )
                .await?;
            *slot = Some((index, ticks, pts_us, ticket));
            Ok(())
        })
    }

    fn prepare_host_frame<'a>(
        &'a self,
        index: i64,
        ticks: i64,
        pts_us: i64,
    ) -> BoxedFuture<'a, FrameDescriptor> {
        Box::pin(async move {
            let Some(bridge) = self.frame_bridge.as_ref() else {
                return Err(EngineError::new(
                    EngineErrorCode::HostUnsupported,
                    "native export host frame bridge is not bound",
                )
                .with_detail("fallback", PUBLIC_WEB_FALLBACK));
            };
            let prefetched = {
                let mut slot = self.prefetched_host_frame.lock().await;
                match slot.take() {
                    Some((cached_idx, cached_ticks, cached_pts, ticket))
                        if cached_idx == index && cached_ticks == ticks && cached_pts == pts_us =>
                    {
                        Some(ticket)
                    }
                    _ => None,
                }
            };
            let prepared = match prefetched {
                Some(ticket) => ticket.wait().await?,
                None => {
                    bridge
                        .request_frame(
                            &self.config.request.session_id,
                            &self.config.request.job_id,
                            index,
                            ticks,
                            pts_us,
                            self.config.width,
                            self.config.height,
                            self.config.position_scale,
                        )
                        .await?
                }
            };
            let (frame, uploaded_ids) = super::materialize_portable_frame_from_prepared(
                self.resources.render_state(),
                prepared,
            )?;
            self.resources.drain_pending_publications()?;
            let keep: HashSet<String> = uploaded_ids.into_iter().collect();
            self.portable_textures.lock().extend(keep.iter().cloned());
            *self.frame_portable_textures.lock() = keep;
            self.frame_textures.lock().clear();
            self.frame_media_occurrences.lock().clear();
            Ok(frame)
        })
    }

    fn release<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            *self.prefetched_host_frame.lock().await = None;
            self.release_textures();
            Ok(())
        })
    }
}

/// Visual omissions that the native host cannot compensate for. Optional
/// plugin elements are deliberately isolated by Rust (`unsupported-element`),
/// but effects, masks and background blur are supported builtins; rendering
/// them as if absent would produce wrong media, so the export fails with a
/// precise fallback diagnostic instead.
pub(super) fn reject_visual_diagnostics(
    diagnostics: &[rimecut_timeline::scene_frame::SceneFrameDiagnostic],
) -> Result<(), EngineError> {
    const FATAL_CODES: [&str; 6] = [
        "missing-effect-provider",
        "invalid-effect-provider",
        "missing-background-provider",
        "invalid-background-provider",
        "unsupported-mask",
        "missing-motion-gauge-provider",
    ];
    let Some(diagnostic) = diagnostics
        .iter()
        .find(|diagnostic| FATAL_CODES.contains(&diagnostic.code.as_str()))
    else {
        return Ok(());
    };
    Err(EngineError::new(
        EngineErrorCode::HostUnsupported,
        format!(
            "native rendering cannot render {}: {}",
            diagnostic.code, diagnostic.message
        ),
    )
    .with_detail("diagnosticCode", diagnostic.code.clone())
    .with_detail("occurrenceId", diagnostic.occurrence_id.clone())
    .with_detail("fallback", PUBLIC_WEB_FALLBACK))
}

/// The native driver has no panorama pass contribution. Check the sampled
/// scene (including nested frames) before a front-lens texture can reach the
/// encoder. The existing export fallback materializes the same host provider
/// as the preview, including its projection and paired-lens decode.
fn reject_missing_panorama_provider(
    textures: &[SceneFrameTexture],
    panoramic_media_ids: &HashSet<String>,
) -> Result<(), EngineError> {
    for texture in textures {
        if let Some(child) = &texture.scene {
            reject_missing_panorama_provider(&child.textures, panoramic_media_ids)?;
        }
        if matches!(texture.kind.as_str(), "video" | "image")
            && (texture
                .media_id
                .as_ref()
                .is_some_and(|id| panoramic_media_ids.contains(id))
                || matches!(
                    texture.params.get("panorama.mode").and_then(Value::as_str),
                    Some("little-planet" | "erp" | "avm")
                ))
        {
            return Err(EngineError::new(
                EngineErrorCode::HostUnsupported,
                "native export requires a host panorama provider to render the active clip",
            )
            .with_detail("diagnosticCode", "missing-panorama-provider")
            .with_detail("occurrenceId", texture.occurrence_id.clone())
            .with_detail("fallback", PUBLIC_WEB_FALLBACK));
        }
    }
    Ok(())
}

fn reject_missing_gyro_provider(textures: &[SceneFrameTexture]) -> Result<(), EngineError> {
    for texture in textures {
        if let Some(child) = &texture.scene {
            reject_missing_gyro_provider(&child.textures)?;
        }
        if texture.kind == "video"
            && texture.params.get("gyro.enabled").and_then(Value::as_bool) == Some(true)
        {
            return Err(EngineError::new(
                EngineErrorCode::HostUnsupported,
                "native export requires a host gyro stabilization provider for the active clip",
            )
            .with_detail("diagnosticCode", "missing-gyro-provider")
            .with_detail("occurrenceId", texture.occurrence_id.clone())
            .with_detail("fallback", PUBLIC_WEB_FALLBACK));
        }
    }
    Ok(())
}

pub(super) fn textures_need_host_materialization(textures: &[SceneFrameTexture]) -> bool {
    for texture in textures {
        if let Some(child) = &texture.scene {
            if reject_visual_diagnostics(&child.diagnostics).is_err()
                || textures_need_host_materialization(&child.textures)
            {
                return true;
            }
        }
        if matches!(texture.kind.as_str(), "gauge" | "sticker" | "pixelmask") {
            return true;
        }
        if let Some(recipe) = texture.recipe.as_ref().and_then(Value::as_object) {
            if recipe.get("shape").and_then(Value::as_str) == Some("pixelmask")
                || recipe.contains_key("matteTextureId")
            {
                return true;
            }
        }
    }
    false
}

fn is_pure_rust_builtin_effect(effect_type: &str) -> bool {
    // Built-in shader effects evaluate completely in Rust (`crates/effects`),
    // except `effect-lut` whose 2D PNG LUT asset URL or 3D Cube LUT asset must
    // be loaded by the WebView host.
    !effect_type.is_empty()
        && effect_type != "effect-lut"
        && effects::is_builtin_effect(effect_type)
}

fn is_pure_rust_vector_mask(mask: &serde_json::Map<String, Value>) -> bool {
    let params = mask.get("params").and_then(Value::as_object);
    if params
        .and_then(|values| values.get("enabled"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return true;
    }
    if params
        .and_then(|values| values.get("matteId"))
        .and_then(Value::as_str)
        .is_some_and(|matte_id| !matte_id.is_empty())
        || params
            .and_then(|values| values.get("matteTextureId"))
            .is_some_and(|value| !value.is_null())
    {
        return false;
    }
    let shape = mask
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("rectangle");
    // All 8 geometric/freeform vector shapes rasterize deterministically in
    // Rust without external font downloads or provider pixel-mask mattes.
    // `pixelmask` and `text` masks (which may reference remote Google Web
    // Fonts) stay routed through the host frame bridge.
    matches!(
        shape,
        "rectangle"
            | "cinematic-bars"
            | "ellipse"
            | "diamond"
            | "star"
            | "heart"
            | "split"
            | "freeform"
    )
}

fn element_requires_host_frame_preparation(
    map: &serde_json::Map<String, Value>,
    panoramic_media_ids: &HashSet<String>,
) -> bool {
    if let Some(kind) = map.get("type").and_then(Value::as_str) {
        if matches!(kind, "gauge" | "sticker" | "pixelmask" | "scene") {
            return true;
        }
        if kind == "effect" {
            let Some(effect_type) = map.get("effectType").and_then(Value::as_str) else {
                return true;
            };
            if !is_pure_rust_builtin_effect(effect_type) {
                return true;
            }
        }
        if matches!(kind, "video" | "image")
            && map
                .get("mediaId")
                .and_then(Value::as_str)
                .is_some_and(|id| panoramic_media_ids.contains(id))
        {
            return true;
        }
        if kind == "template-clip" {
            if let Some(overrides) = map.get("mediaOverrides").and_then(Value::as_object) {
                if overrides.values().any(|value| {
                    value
                        .as_str()
                        .is_some_and(|id| panoramic_media_ids.contains(id))
                }) {
                    return true;
                }
            }
            if let Some(template_scene) = map.get("templateScene") {
                if scene_elements_require_host_frame_preparation(
                    template_scene,
                    panoramic_media_ids,
                ) {
                    return true;
                }
            }
        }
    }
    if let Some(params) = map.get("params").and_then(Value::as_object) {
        if params.get("gyro.enabled").and_then(Value::as_bool) == Some(true) {
            return true;
        }
        if matches!(
            params.get("panorama.mode").and_then(Value::as_str),
            Some("little-planet" | "erp" | "avm")
        ) {
            return true;
        }
    }
    if let Some(effects_list) = map.get("effects").and_then(Value::as_array) {
        for effect in effects_list {
            let Some(effect_obj) = effect.as_object() else {
                return true;
            };
            if effect_obj.get("enabled").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            let Some(effect_type) = effect_obj.get("type").and_then(Value::as_str) else {
                continue;
            };
            if effect_type.is_empty() {
                continue;
            }
            if !is_pure_rust_builtin_effect(effect_type) {
                return true;
            }
        }
    }
    if map
        .get("effectGroups")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty())
    {
        return true;
    }
    if let Some(masks) = map.get("masks").and_then(Value::as_array) {
        for mask in masks {
            let Some(mask_obj) = mask.as_object() else {
                return true;
            };
            if !is_pure_rust_vector_mask(mask_obj) {
                return true;
            }
        }
    }
    if map.get("mask").is_some_and(|mask| !mask.is_null()) {
        return true;
    }
    false
}

fn is_pure_rust_builtin_transition(transition: &serde_json::Map<String, Value>) -> bool {
    if transition.get("enabled").and_then(Value::as_bool) == Some(false) {
        return true;
    }
    transition
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(transitions::is_builtin_transition)
}

fn scene_elements_require_host_frame_preparation(
    value: &Value,
    panoramic_media_ids: &HashSet<String>,
) -> bool {
    match value {
        Value::Array(items) => items
            .iter()
            .any(|item| scene_elements_require_host_frame_preparation(item, panoramic_media_ids)),
        Value::Object(map) => {
            if let Some(transitions) = map.get("transitions").and_then(Value::as_array) {
                if transitions.iter().any(|item| {
                    !item
                        .as_object()
                        .is_some_and(is_pure_rust_builtin_transition)
                }) {
                    return true;
                }
            }
            if map.contains_key("type")
                && (map.contains_key("startTime")
                    || map.contains_key("duration")
                    || map.contains_key("mediaId")
                    || map.contains_key("effectType")
                    || map.contains_key("masks")
                    || map.contains_key("effects"))
            {
                return element_requires_host_frame_preparation(map, panoramic_media_ids);
            }
            map.values().any(|child| {
                matches!(child, Value::Object(_) | Value::Array(_))
                    && scene_elements_require_host_frame_preparation(child, panoramic_media_ids)
            })
        }
        _ => false,
    }
}

fn scene_requires_host_frame_preparation(
    scene_payload: &Value,
    _background: Option<&Value>,
    panoramic_media_ids: &HashSet<String>,
) -> bool {
    // Built-in solid/CSS/blur backgrounds evaluate natively in `build_scene_frame`
    // (`gaussian_blur_passes`), so only host-evaluated scene elements require
    // `ExportFrameBridge`.
    scene_elements_require_host_frame_preparation(scene_payload, panoramic_media_ids)
}

fn passes_need_host_assets(groups: &[Vec<effects::EffectPass>]) -> bool {
    groups.iter().flatten().any(|pass| {
        pass.lut3d_asset_id.is_some()
            || pass
                .aux_texture_id
                .as_deref()
                .is_some_and(|id| id.starts_with("aux:"))
    })
}

pub(super) fn frame_items_need_host_assets(items: &[FrameItemDescriptor]) -> bool {
    items.iter().any(|item| match item {
        FrameItemDescriptor::Layer(layer) => passes_need_host_assets(&layer.effect_pass_groups),
        FrameItemDescriptor::Transition(transition) => {
            passes_need_host_assets(&transition.layer_a.effect_pass_groups)
                || passes_need_host_assets(&transition.layer_b.effect_pass_groups)
        }
        FrameItemDescriptor::SceneEffect {
            effect_pass_groups, ..
        } => passes_need_host_assets(effect_pass_groups),
    })
}

fn needs_host_frame_preparation(
    output: &rimecut_timeline::scene_frame::SceneFrameOutput,
    panoramic_media_ids: &HashSet<String>,
) -> bool {
    reject_visual_diagnostics(&output.diagnostics).is_err()
        || reject_missing_panorama_provider(&output.textures, panoramic_media_ids).is_err()
        || reject_missing_gyro_provider(&output.textures).is_err()
        || textures_need_host_materialization(&output.textures)
        || frame_items_need_host_assets(&output.frame.items)
}

fn rewrite_texture_ids(frame: &mut FrameDescriptor, aliases: &HashMap<String, String>) {
    if aliases.is_empty() {
        return;
    }
    for item in &mut frame.items {
        match item {
            FrameItemDescriptor::Layer(layer) => rewrite_layer(layer, aliases),
            FrameItemDescriptor::Transition(transition) => {
                rewrite_layer(&mut transition.layer_a, aliases);
                rewrite_layer(&mut transition.layer_b, aliases);
            }
            FrameItemDescriptor::SceneEffect {
                effect_pass_groups,
                masks,
            } => {
                rewrite_effect_pass_groups(effect_pass_groups, aliases);
                rewrite_masks(masks, aliases);
            }
        }
    }
}

fn rewrite_id(target: &mut String, aliases: &HashMap<String, String>) {
    if let Some(alias) = aliases.get(target) {
        *target = alias.clone();
    }
}

fn rewrite_masks(masks: &mut [compositor::LayerMaskDescriptor], aliases: &HashMap<String, String>) {
    for mask in masks {
        rewrite_id(&mut mask.texture_id, aliases);
    }
}

fn rewrite_effect_pass_groups(
    groups: &mut [Vec<effects::EffectPass>],
    aliases: &HashMap<String, String>,
) {
    for group in groups {
        rewrite_effect_passes(group, aliases);
    }
}

fn rewrite_effect_passes(passes: &mut [effects::EffectPass], aliases: &HashMap<String, String>) {
    for pass in passes {
        if let Some(aux) = pass.aux_texture_id.as_mut() {
            rewrite_id(aux, aliases);
        }
    }
}

fn rewrite_layer(layer: &mut LayerDescriptor, aliases: &HashMap<String, String>) {
    rewrite_id(&mut layer.texture_id, aliases);
    rewrite_masks(&mut layer.masks, aliases);
    rewrite_effect_pass_groups(&mut layer.effect_pass_groups, aliases);
    rewrite_effect_passes(&mut layer.pre_transform_passes, aliases);
}

/// Driver owning schedule-step evaluation and terminal bookkeeping. The codec
/// owns bytes; the driver only observes the finalized sink length.
pub(super) struct NativeExportDriver {
    config: Arc<NativeExportConfig>,
    io: Arc<dyn NativeExportSink>,
    cancel_requested: AtomicBool,
    started: AtomicBool,
    drained: AtomicBool,
}

impl NativeExportDriver {
    fn new(config: Arc<NativeExportConfig>, io: Arc<dyn NativeExportSink>) -> Self {
        Self {
            config,
            io,
            cancel_requested: AtomicBool::new(false),
            started: AtomicBool::new(false),
            drained: AtomicBool::new(false),
        }
    }

    #[cfg(test)]
    fn with_io(config: Arc<NativeExportConfig>, io: Arc<dyn NativeExportSink>) -> Self {
        Self::new(config, io)
    }

    fn cancelled(&self) -> EngineError {
        EngineError::new(
            EngineErrorCode::ExportCancelled,
            "native export was cancelled",
        )
    }

    fn scheduled_frame(&self, target_index: i64) -> Option<(i64, i64, i64)> {
        let (local_ticks, pts_us) =
            rimecut_timeline::export_frame_time(&self.config.plan, target_index).ok()?;
        let base_ticks = (i128::from(self.config.request.start_us) * i128::from(TICKS_PER_SECOND)
            + 500_000)
            / 1_000_000;
        let ticks = i64::try_from(base_ticks).ok()?.checked_add(local_ticks)?;
        Some((target_index, ticks, pts_us))
    }
}

impl AsyncExportJobDriver for NativeExportDriver {
    fn provider_id(&self) -> &str {
        &self.config.provider_id
    }

    fn initialize<'a>(
        &'a self,
        _document_snapshot: &'a Value,
    ) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            if self.cancel_requested.load(Ordering::Acquire) {
                return Err(self.cancelled());
            }
            if self.started.swap(true, Ordering::AcqRel) {
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    "native export driver was initialized twice",
                ));
            }
            self.io.begin(&self.config).await.map_err(|error| {
                enforce_strict_native_policy(error, self.config.strict_native_backend)
            })?;
            if self.config.uses_host_frame_preparation && self.io.supports_host_frame_preparation()
            {
                if let Some((index, ticks, pts_us)) = self.scheduled_frame(0) {
                    self.io
                        .prefetch_host_frame(index, ticks, pts_us)
                        .await
                        .map_err(|error| {
                            enforce_strict_native_policy(error, self.config.strict_native_backend)
                        })?;
                }
            }
            Ok(ExportStepResult::bytes(0))
        })
    }

    fn drive<'a>(
        &'a self,
        step: ExportStep,
        _document_snapshot: &'a Value,
    ) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            if self.cancel_requested.load(Ordering::Acquire) {
                return Err(self.cancelled());
            }
            let strict = self.config.strict_native_backend;
            let result: Result<ExportStepResult, EngineError> = match step {
                ExportStep::Frame {
                    index,
                    ticks,
                    pts_us,
                    ..
                } => {
                    let timestamp_secs = pts_us as f64 / 1_000_000.0;
                    if self.config.uses_host_frame_preparation
                        && self.io.supports_host_frame_preparation()
                    {
                        let frame = self.io.prepare_host_frame(index, ticks, pts_us).await?;
                        self.io.feed(&frame, timestamp_secs).await?;
                        // Pre-dispatch frame `index + 1` strictly AFTER `feed(index)`
                        // has submitted its GPU command list and retired prior cut
                        // textures, overlapping WebView preparation with interleaved
                        // AudioWindow muxing and async hardware encoding while
                        // preserving single-frame occurrence texture safety.
                        if !self.cancel_requested.load(Ordering::Acquire) {
                            if let Some((next_index, next_ticks, next_pts_us)) =
                                self.scheduled_frame(index + 1)
                            {
                                self.io
                                    .prefetch_host_frame(next_index, next_ticks, next_pts_us)
                                    .await?;
                            }
                        }
                        Ok(ExportStepResult::bytes(0))
                    } else {
                        let time = ticks;
                        let request = SceneFrameRequest {
                            payload: self.config.scene_payload.clone(),
                            time,
                            width: self.config.width,
                            height: self.config.height,
                            position_scale: self.config.position_scale,
                            background: self.config.background.clone(),
                            media: self.config.media.clone(),
                            contributions: json!({}),
                        };
                        let output = build_scene_frame(&request).map_err(|error| {
                            EngineError::new(
                                EngineErrorCode::ExportFailed,
                                format!("Rust scene frame build failed at tick {time}: {error}"),
                            )
                            .with_detail("ticks", time)
                        })?;
                        if needs_host_frame_preparation(&output, &self.config.panoramic_media_ids)
                            && self.io.supports_host_frame_preparation()
                        {
                            let frame = self.io.prepare_host_frame(index, ticks, pts_us).await?;
                            self.io.feed(&frame, timestamp_secs).await?;
                            Ok(ExportStepResult::bytes(0))
                        } else {
                            reject_visual_diagnostics(&output.diagnostics)?;
                            reject_missing_panorama_provider(
                                &output.textures,
                                &self.config.panoramic_media_ids,
                            )?;
                            reject_missing_gyro_provider(&output.textures)?;
                            if frame_items_need_host_assets(&output.frame.items) {
                                return Err(EngineError::new(
                                    EngineErrorCode::HostUnsupported,
                                    "native export requires a host effect asset provider (LUT) for the active clip",
                                )
                                .with_detail("diagnosticCode", "missing-effect-provider")
                                .with_detail("fallback", PUBLIC_WEB_FALLBACK));
                            }
                            let mut frame = output.frame;
                            self.io.materialize(&output.textures, &mut frame).await?;
                            self.io.feed(&frame, timestamp_secs).await?;
                            Ok(ExportStepResult::bytes(0))
                        }
                    }
                }
                ExportStep::AudioWindow {
                    start_sample,
                    sample_count,
                    sample_rate,
                    ..
                } => {
                    if !self.config.include_audio {
                        return Err(enforce_strict_native_policy(
                            missing_native_audio_source(),
                            strict,
                        ));
                    }
                    self.io
                        .feed_audio(start_sample, sample_count, sample_rate)
                        .await?;
                    Ok(ExportStepResult::bytes(0))
                }
            };
            result.map_err(|error| enforce_strict_native_policy(error, strict))
        })
    }

    fn finalize<'a>(&'a self, _document_snapshot: &'a Value) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            if self.cancel_requested.load(Ordering::Acquire) {
                return Err(self.cancelled());
            }
            let reported = self.io.finish().await?;
            let bytes = match self.config.output_kind {
                MediaSourceKind::ContentUri => reported.ok_or_else(|| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        "native export did not report the finalized content URI length; cannot verify non-empty media",
                    )
                    .with_detail("outputPath", self.config.output_path.clone())
                })?,
                _ => observe_output_length(&self.config.output_path)?,
            };
            if bytes == 0 {
                if !self.config.output_path.starts_with("content://") {
                    let _ = std::fs::remove_file(&self.config.output_path);
                }
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    "native export sink contains no finalized media bytes",
                )
                .with_detail("outputPath", self.config.output_path.clone()));
            }
            // The core has not acknowledged finalize yet. Cancellation can
            // still win and must drain even a fully written staging file.
            Ok(ExportStepResult::bytes(bytes))
        })
    }

    fn request_cancel(&self) {
        self.cancel_requested.store(true, Ordering::Release);
    }

    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            if self.drained.swap(true, Ordering::AcqRel) {
                return Ok(());
            }
            let cancellation = self.io.cancel().await;
            let release = self.io.release().await;
            cancellation.and(release)
        })
    }
}

/// Observe the real sink instead of trusting a counter. Content URIs cannot be
/// stat'ed as paths; the native codec reports their finalized length through
/// `export_finish`, so `reported` is `Some` for that destination kind.
fn observe_output_length(output_path: &str) -> Result<u64, EngineError> {
    if output_path.starts_with("content://") {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "native export did not report the finalized content URI length; cannot verify non-empty media",
        )
        .with_detail("outputPath", output_path.to_owned()));
    }
    let metadata = std::fs::metadata(output_path).map_err(|error| {
        EngineError::new(
            EngineErrorCode::ExportFailed,
            format!("native export output is not readable: {error}"),
        )
        .with_detail("outputPath", output_path.to_owned())
    })?;
    if !metadata.is_file() {
        return Err(EngineError::new(
            EngineErrorCode::ExportFailed,
            "native export output is not a file",
        )
        .with_detail("outputPath", output_path.to_owned()));
    }
    Ok(metadata.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rimecut_timeline::{build_export_plan, ExportFrameRate, ExportPlanRequest};
    use std::path::{Path, PathBuf};

    #[tokio::test]
    async fn exact_decode_consumes_packet_backpressure_without_advancing_the_requested_output() {
        let mut calls = 0;
        let result = decode_until_ready(
            || {
                calls += 1;
                std::future::ready(if calls < 4 {
                    Err("native-frame-pending: exact seek is filling the packet ring".into())
                } else {
                    Ok(json!({"textureId":"trimmed-source", "sampleIndex":42}))
                })
            },
            std::time::Duration::from_secs(5),
        )
        .await
        .expect("exact output completes");
        assert_eq!(calls, 4);
        assert_eq!(result["textureId"], "trimmed-source");
        let mut terminal_calls = 0;
        let failure = decode_until_ready(
            || {
                terminal_calls += 1;
                std::future::ready(Err("native device removed".into()))
            },
            std::time::Duration::from_secs(5),
        )
        .await
        .expect_err("terminal errors propagate");
        assert_eq!(failure, "native device removed");
        assert_eq!(terminal_calls, 1);
    }

    #[tokio::test]
    async fn exact_decode_pending_has_a_completion_bound() {
        let failure = decode_until_ready(
            || std::future::ready(Err("native-frame-pending: blocked consumer".into())),
            std::time::Duration::ZERO,
        )
        .await
        .expect_err("pending must not retry forever");
        assert!(failure.contains("did not complete"));
        assert!(failure.contains("blocked consumer"));
    }

    fn plan(frame_count: u32) -> ExportPlan {
        build_export_plan(&ExportPlanRequest {
            payload_version: 1,
            duration_ticks: i64::from(frame_count) * 120_000,
            fps: ExportFrameRate {
                numerator: 1,
                denominator: 1,
            },
            sample_rate: None,
            audio_window_size_ms: None,
            include_tail_frame: false,
        })
        .expect("plan")
    }

    fn document_json(destination_kind: &str, include_audio: bool) -> Value {
        json!({
            "projectId": "export-driver-test",
            "schemaVersion": 2,
            "revision": {"counter": 0, "hash": "0".repeat(64)},
            "metadata": {
                "title": "driver",
                "createdAtMs": 0,
                "updatedAtMs": 0,
                "host": {"platform": "windows", "appVersion": "test"}
            },
            "providers": {
                "runtime.media.codec/v1": {
                    "providerId": "org.rimecut.native-windows",
                    "capabilityVersion": "v1"
                },
                "runtime.gpu.device/v1": {
                    "providerId": "org.rimecut.native-windows",
                    "capabilityVersion": "v1"
                }
            },
            "timeline": {
                "durationMicroseconds": 2_000_000,
                "frameRateNumerator": 1,
                "frameRateDenominator": 1,
                "sampleRate": 48_000,
                "channels": 2
            },
            "renderSettings": {
                "width": 640,
                "height": 360,
                "background": {"type": "solid", "color": "#000000"}
            },
            "media": [],
            "scenes": [{
                "sceneId": "scene",
                "ownerFeatureId": "rimecut.timeline",
                "payloadSchemaVersion": 1,
                "payloadHash": "0".repeat(64),
                "payload": {
                    "id": "scene",
                    "tracks": {
                        "main": {"id": "main", "type": "video", "elements": [], "transitions": []},
                        "overlay": [],
                        "audio": []
                    }
                }
            }],
            "encoderConfig": {
                "width": 640,
                "height": 360,
                "codec": "h264",
                "bitrate": 4_000_000,
                "includeAudio": include_audio
            },
            "destinationKind": destination_kind
        })
    }

    fn request_at(kind: MediaSourceKind, locator: Option<String>) -> ExportJobRequest {
        let mut request = ExportJobRequest {
            session_id: "session".into(),
            job_id: "job".into(),
            scene_id: "scene".into(),
            destination: MediaSourceDescriptor {
                media_id: "out".into(),
                kind,
                locator: String::new(),
                mime_type: Some("video/mp4".into()),
                telemetry: None,
            },
            start_us: 0,
            end_us: 2_000_000,
            document_revision: None,
            provider_set_id: None,
            encoder_config: Some(json!({
                "width": 640,
                "height": 360,
                "codec": "h264",
                "bitrate": 4_000_000,
                "includeAudio": false
            })),
        };
        request.destination.locator = locator.unwrap_or_else(|| match kind {
            MediaSourceKind::ContentUri => "content://media/external/video/media/7".into(),
            _ => std::env::temp_dir()
                .join(format!("rimecut-export-{}-out.mp4", std::process::id()))
                .to_string_lossy()
                .into_owned(),
        });
        request
    }

    fn resolve(
        kind: MediaSourceKind,
        include_audio: bool,
    ) -> Result<NativeExportConfig, EngineError> {
        resolve_at(kind, include_audio, None)
    }

    fn test_stage_root() -> PathBuf {
        std::env::temp_dir().join(format!("rimecut-export-stage-{}", std::process::id()))
    }

    fn resolve_at(
        kind: MediaSourceKind,
        include_audio: bool,
        locator: Option<String>,
    ) -> Result<NativeExportConfig, EngineError> {
        resolve_with_root(kind, include_audio, locator, Some(test_stage_root()))
    }

    fn resolve_with_root(
        kind: MediaSourceKind,
        include_audio: bool,
        locator: Option<String>,
        stage_root: Option<PathBuf>,
    ) -> Result<NativeExportConfig, EngineError> {
        let mut request = request_at(kind, locator);
        if let Some(config) = request
            .encoder_config
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            config.insert("includeAudio".into(), Value::Bool(include_audio));
        }
        let snapshot = document_json("unused", include_audio);
        resolve_native_export_config(
            &request,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            stage_root.as_deref(),
        )
    }

    struct FileSink {
        path: PathBuf,
        frames: Mutex<Vec<(Value, f64)>>,
        cancel_called: AtomicBool,
        finish_called: AtomicBool,
        fail_feed_after: Option<usize>,
        reported_bytes: Option<u64>,
        bytes_on_begin: usize,
        begun: Mutex<Option<(String, u64, u32, u32, bool)>>,
        gate_first_frame: bool,
        gate_finish: bool,
        finish_entered: Arc<tokio::sync::Notify>,
        release_finish: Arc<tokio::sync::Notify>,
        first_frame: Arc<tokio::sync::Notify>,
        release_first_frame: Arc<tokio::sync::Notify>,
    }

    impl FileSink {
        fn new(path: PathBuf) -> Self {
            Self {
                path,
                frames: Mutex::new(Vec::new()),
                cancel_called: AtomicBool::new(false),
                finish_called: AtomicBool::new(false),
                fail_feed_after: None,
                reported_bytes: None,
                bytes_on_begin: 0,
                begun: Mutex::new(None),
                gate_first_frame: false,
                gate_finish: false,
                finish_entered: Arc::new(tokio::sync::Notify::new()),
                release_finish: Arc::new(tokio::sync::Notify::new()),
                first_frame: Arc::new(tokio::sync::Notify::new()),
                release_first_frame: Arc::new(tokio::sync::Notify::new()),
            }
        }
    }

    impl NativeExportSink for FileSink {
        fn begin<'a>(&'a self, config: &'a NativeExportConfig) -> BoxedFuture<'a, ()> {
            Box::pin(async move {
                *self.begun.lock() = Some((
                    config.codec.clone(),
                    config.bitrate,
                    config.width,
                    config.height,
                    config.include_audio,
                ));
                std::fs::write(&self.path, vec![0x5a_u8; self.bytes_on_begin]).map_err(
                    |error| EngineError::new(EngineErrorCode::ExportFailed, error.to_string()),
                )?;
                Ok(())
            })
        }

        fn feed<'a>(
            &'a self,
            frame: &'a FrameDescriptor,
            timestamp_secs: f64,
        ) -> BoxedFuture<'a, ()> {
            Box::pin(async move {
                let gate = {
                    let mut frames = self.frames.lock();
                    frames.push((
                        serde_json::to_value(frame).expect("serialize test frame"),
                        timestamp_secs,
                    ));
                    if self
                        .fail_feed_after
                        .is_some_and(|limit| frames.len() > limit)
                    {
                        return Err(EngineError::new(
                            EngineErrorCode::ExportFailed,
                            "injected sink failure",
                        ));
                    }
                    self.gate_first_frame && frames.len() == 1
                };
                if gate {
                    self.first_frame.notify_one();
                    self.release_first_frame.notified().await;
                }
                Ok(())
            })
        }

        fn finish<'a>(&'a self) -> BoxedFuture<'a, Option<u64>> {
            Box::pin(async move {
                self.finish_called.store(true, Ordering::Release);
                if self.gate_finish {
                    self.finish_entered.notify_one();
                    self.release_finish.notified().await;
                }
                Ok(self.reported_bytes)
            })
        }

        fn cancel<'a>(&'a self) -> BoxedFuture<'a, ()> {
            Box::pin(async move {
                self.cancel_called.store(true, Ordering::Release);
                let _ = std::fs::remove_file(&self.path);
                Ok(())
            })
        }

        fn materialize<'a>(
            &'a self,
            textures: &'a [SceneFrameTexture],
            frame: &'a mut FrameDescriptor,
        ) -> BoxedFuture<'a, ()> {
            Box::pin(async move {
                for texture in textures {
                    return Err(EngineError::new(
                        EngineErrorCode::HostUnsupported,
                        format!("test sink cannot materialize {}", texture.id),
                    ));
                }
                rewrite_texture_ids(frame, &HashMap::new());
                Ok(())
            })
        }

        fn release<'a>(&'a self) -> BoxedFuture<'a, ()> {
            Box::pin(async move { Ok(()) })
        }
    }

    fn job_with(
        driver: Arc<NativeExportDriver>,
        frames: u32,
        path: &str,
    ) -> Arc<dyn rimecut_headless::ExportJob> {
        job_with_request(
            driver,
            frames,
            request_at(MediaSourceKind::NativePath, Some(path.to_owned())),
        )
    }

    fn job_with_request(
        driver: Arc<NativeExportDriver>,
        frames: u32,
        request: ExportJobRequest,
    ) -> Arc<dyn rimecut_headless::ExportJob> {
        Arc::new(rimecut_headless::InMemoryExportJob::with_async_driver(
            request,
            plan(frames),
            document_json("unused", false),
            0,
            None,
            driver,
        ))
    }

    #[tokio::test]
    async fn active_panorama_requests_web_fallback_before_feeding_the_front_lens() {
        let path = std::env::temp_dir().join(format!(
            "rimecut-export-panorama-{}.mp4",
            std::process::id()
        ));
        let path_text = path.to_string_lossy().into_owned();
        let request = request_at(MediaSourceKind::NativePath, Some(path_text.clone()));
        let mut snapshot = document_json("unused", false);
        snapshot["media"] = json!([{
            "mediaId": "pano",
            "descriptorVersion": 1,
            "metadata": {
                "type": "video", "width": 2880, "height": 2880,
                "panoramic": {"projection": "fisheye", "needsStitching": true}
            }
        }]);
        snapshot["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{
            "id": "late-panorama", "type": "video", "mediaId": "pano",
            "startTime": 120_000, "duration": 120_000, "trimStart": 0, "trimEnd": 0,
            "params": {}
        }]);
        let config = resolve_native_export_config(
            &request,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            None,
        )
        .expect("config");
        let sink = Arc::new(FileSink::new(path.clone()));
        let driver = Arc::new(NativeExportDriver::with_io(Arc::new(config), sink.clone()));
        let result = job_with_request(driver, 2, request)
            .result()
            .await
            .expect("job result");
        let error = result.error.expect("native export needs a host provider");
        assert_eq!(error.detail["diagnosticCode"], "missing-panorama-provider");
        assert!(is_public_web_fallback(&error));
        assert_eq!(
            sink.frames.lock().len(),
            1,
            "only the earlier frame was fed"
        );
        assert!(sink.cancel_called.load(Ordering::Acquire));
        assert!(!path.exists(), "the fallback leaves no partial output");
    }

    #[tokio::test]
    async fn finalize_observes_actual_file_length() {
        let path = std::env::temp_dir().join(format!(
            "rimecut-export-identity-{}-{}.mp4",
            std::process::id(),
            "identity"
        ));
        let path_text = path.to_string_lossy().into_owned();
        let config = Arc::new(
            resolve_at(MediaSourceKind::NativePath, false, Some(path_text.clone()))
                .expect("config"),
        );
        let mut sink = FileSink::new(path.clone());
        sink.bytes_on_begin = 4096;
        let sink = Arc::new(sink);
        let driver = Arc::new(NativeExportDriver::with_io(config, sink.clone()));
        let job = job_with(driver, 2, &path_text);
        let result = job.result().await.expect("job result");
        assert_eq!(
            result.status,
            rimecut_headless::ExportResultStatus::Succeeded
        );
        assert_eq!(
            result.output.as_ref().expect("output").byte_length,
            4096,
            "bytes come from the observed file, not a counter"
        );
        assert_eq!(std::fs::metadata(&path).expect("output file").len(), 4096);
        assert_eq!(
            *sink.begun.lock(),
            Some(("h264".to_owned(), 4_000_000, 640, 360, false)),
            "export_begin consumes the explicit Rust job/encoder config"
        );
        let timestamps: Vec<f64> = sink
            .frames
            .lock()
            .iter()
            .map(|(_, timestamp)| *timestamp)
            .collect();
        assert_eq!(timestamps, vec![0.0, 1.0]);
        assert!(sink.finish_called.load(Ordering::Acquire));
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn zero_length_sink_is_a_failure_not_success() {
        let path = std::env::temp_dir().join(format!(
            "rimecut-export-zero-{}-{}.mp4",
            std::process::id(),
            "zero"
        ));
        let path_text = path.to_string_lossy().into_owned();
        let config = Arc::new(
            resolve_at(MediaSourceKind::NativePath, false, Some(path_text.clone()))
                .expect("config"),
        );
        let sink = Arc::new(FileSink::new(path.clone()));
        let driver = Arc::new(NativeExportDriver::with_io(config, sink.clone()));
        let job = job_with(driver, 1, &path_text);
        let result = job.result().await.expect("job result");
        assert_eq!(result.status, rimecut_headless::ExportResultStatus::Failed);
        assert_eq!(
            result.error.as_ref().map(|error| error.code),
            Some(EngineErrorCode::ExportFailed)
        );
        assert!(sink.cancel_called.load(Ordering::Acquire));
        assert!(!path.exists(), "the failed sink leaves no partial output");
    }

    #[tokio::test]
    async fn cancel_drains_and_removes_partial_output() {
        let path = std::env::temp_dir().join(format!(
            "rimecut-export-cancel-{}-{}.mp4",
            std::process::id(),
            "cancel"
        ));
        let path_text = path.to_string_lossy().into_owned();
        let config = Arc::new(
            resolve_at(MediaSourceKind::NativePath, false, Some(path_text.clone()))
                .expect("config"),
        );
        let mut sink = FileSink::new(path.clone());
        sink.bytes_on_begin = 128;
        sink.gate_first_frame = true;
        let first_frame = sink.first_frame.clone();
        let release_first_frame = sink.release_first_frame.clone();
        let sink = Arc::new(sink);
        let driver = Arc::new(NativeExportDriver::with_io(config, sink.clone()));
        let job = job_with(driver, 2, &path_text);
        let result_task = {
            let job = job.clone();
            tokio::spawn(async move { job.result().await })
        };
        first_frame.notified().await;
        // `cancel()` sets the job's flag synchronously before its future is
        // awaited; release the in-flight frame so the run loop can observe it.
        let cancel_future = job.cancel();
        release_first_frame.notify_one();
        let result = result_task
            .await
            .expect("join export task")
            .expect("job result");
        cancel_future.await.expect("cancel completes");
        assert_eq!(
            result.status,
            rimecut_headless::ExportResultStatus::Cancelled
        );
        assert!(sink.cancel_called.load(Ordering::Acquire));
        assert!(!path.exists(), "partial output is removed, not kept");
        assert!(!sink.finish_called.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn failure_cancels_the_sink_and_permits_a_fresh_export() {
        let path = std::env::temp_dir().join(format!(
            "rimecut-export-failure-{}-{}.mp4",
            std::process::id(),
            "failure"
        ));
        let path_text = path.to_string_lossy().into_owned();
        let config = Arc::new(
            resolve_at(MediaSourceKind::NativePath, false, Some(path_text.clone()))
                .expect("config"),
        );
        let mut sink = FileSink::new(path.clone());
        sink.bytes_on_begin = 64;
        sink.fail_feed_after = Some(0);
        let sink = Arc::new(sink);
        let driver = Arc::new(NativeExportDriver::with_io(config.clone(), sink.clone()));
        let job = job_with(driver, 1, &path_text);
        let result = job.result().await.expect("job result");
        assert_eq!(result.status, rimecut_headless::ExportResultStatus::Failed);
        assert!(sink.cancel_called.load(Ordering::Acquire));
        assert!(!path.exists());

        // A new driver instance over the same path can open a fresh sink and
        // succeed; the previous failure did not poison the destination.
        let retry_sink = Arc::new({
            let mut sink = FileSink::new(path.clone());
            sink.bytes_on_begin = 8;
            sink
        });
        let retry = Arc::new(NativeExportDriver::with_io(config, retry_sink.clone()));
        let retry_job = job_with(retry, 1, &path_text);
        let retry_result = retry_job.result().await.expect("retry");
        assert_eq!(
            retry_result.status,
            rimecut_headless::ExportResultStatus::Succeeded
        );
        assert_eq!(retry_result.output.expect("output").byte_length, 8);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn visual_omission_diagnostics_fail_instead_of_rendering_without_features() {
        use rimecut_timeline::scene_frame::SceneFrameDiagnostic;
        let diagnostic = SceneFrameDiagnostic {
            code: "missing-background-provider".into(),
            message: "Blur background requires an effect provider pass".into(),
            occurrence_id: "background".into(),
            raw: Value::Null,
        };
        let error = reject_visual_diagnostics(&[diagnostic]).expect_err("visual omission fails");
        assert_eq!(error.code, EngineErrorCode::HostUnsupported);
        assert_eq!(
            error.detail.get("fallback").and_then(Value::as_str),
            Some(PUBLIC_WEB_FALLBACK)
        );
        let isolated = SceneFrameDiagnostic {
            code: "unsupported-element".into(),
            message: "Unsupported element type future-plugin".into(),
            occurrence_id: "main/future".into(),
            raw: Value::Null,
        };
        reject_visual_diagnostics(&[isolated]).expect("optional plugin isolation is allowed");
        let gauge = SceneFrameDiagnostic {
            code: "missing-motion-gauge-provider".into(),
            message: "Motion gauge requires host pose sampling".into(),
            occurrence_id: "graphics/motion-attitude".into(),
            raw: Value::Null,
        };
        let error = reject_visual_diagnostics(&[gauge]).expect_err("pose needs the host provider");
        assert!(is_public_web_fallback(&error));
    }

    #[test]
    fn export_host_shares_the_attached_render_state_handle() {
        let host = NativeExportHost::new();
        assert!(host.render_state().is_none());
        let runtime_handle = host.render_state_handle();
        *runtime_handle.lock() = Some(crate::rendering::state::RenderState::new());
        assert!(
            host.render_state().is_some(),
            "the factory and runtime must observe the same RenderState; a second GPU device is never created"
        );
    }

    #[test]
    fn audio_request_is_rejected_with_exact_capability_diagnostic() {
        let error = resolve(MediaSourceKind::NativePath, true).expect_err("audio unsupported");
        assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
        assert_eq!(
            error.detail.get("capability").and_then(Value::as_str),
            Some(NATIVE_AUDIO_SOURCE_CAPABILITY)
        );
        assert_eq!(
            error.detail.get("fallback").and_then(Value::as_str),
            Some(PUBLIC_WEB_FALLBACK)
        );
        assert!(is_public_web_fallback(&error));
    }

    #[test]
    fn non_native_provider_pair_is_rejected_with_fallback() {
        let request = request_at(MediaSourceKind::NativePath, None);
        let mut snapshot = document_json("unused", false);
        snapshot["providers"]["runtime.media.codec/v1"]["providerId"] =
            Value::String("org.rimecut.web-codec".into());
        let error = resolve_native_export_config(
            &request,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            None,
        )
        .expect_err("web provider pair is not native");
        assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
        assert_eq!(
            error.detail.get("fallback").and_then(Value::as_str),
            Some(PUBLIC_WEB_FALLBACK)
        );
        assert!(is_public_web_fallback(&error));
    }

    const POOL_LOCATOR: &str = "prj-conformance/export-7f3.mp4";

    fn pool_config() -> NativeExportConfig {
        resolve_with_root(
            MediaSourceKind::Pool,
            false,
            Some(POOL_LOCATOR.to_owned()),
            Some(test_stage_root()),
        )
        .expect("pool config")
    }

    #[test]
    fn pool_destination_resolves_to_the_attached_stage_root() {
        let config = pool_config();
        let expected = test_stage_root()
            .join("prj-conformance")
            .join("export-7f3.mp4");
        assert_eq!(Path::new(&config.output_path), expected.as_path());
        assert_eq!(config.output_kind, MediaSourceKind::Pool);
        assert_eq!(
            config.request.destination.kind,
            MediaSourceKind::Pool,
            "the canonical request destination is never rewritten to a path"
        );
        assert_eq!(config.request.destination.locator, POOL_LOCATOR);
        assert_eq!(
            config.stage_root.as_deref(),
            Some(test_stage_root().as_path())
        );
    }

    #[test]
    fn pool_destination_without_an_attached_stage_root_is_an_explicit_web_fallback() {
        let error = resolve_with_root(
            MediaSourceKind::Pool,
            false,
            Some(POOL_LOCATOR.to_owned()),
            None,
        )
        .expect_err("no staging root");
        assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
        assert_eq!(
            error.detail.get("capability").and_then(Value::as_str),
            Some(POOL_STORAGE_CAPABILITY)
        );
        assert!(is_public_web_fallback(&error));
    }

    #[test]
    fn pool_locator_traversal_and_non_pool_shapes_are_rejected() {
        let root = test_stage_root();
        for locator in [
            "",
            "   ",
            "onlykey.mp4",
            "prj/../escape.mp4",
            "../prj/out.mp4",
            "prj/nested/out.mp4",
            "/prj/out.mp4",
            "prj\\..\\escape.mp4",
            "C:/prj/out.mp4",
            "prj/out.mp4:stream",
            "prj/..",
            "prj/.",
            "prj /out.mp4",
            "prj/out.mp4 ",
            "prj//out.mp4",
        ] {
            let error = match resolve_pool_stage_path(&root, locator) {
                Ok(path) => panic!("locator {locator:?} must be rejected, resolved to {path:?}"),
                Err(error) => error,
            };
            assert_eq!(
                error.code,
                EngineErrorCode::ExportFailed,
                "locator {locator:?} is a malformed pool locator, not a capability gap"
            );
            assert!(
                !is_public_web_fallback(&error),
                "retrying a traversal on the public pipeline cannot help: {locator:?}"
            );
        }
        assert_eq!(
            resolve_pool_stage_path(&root, POOL_LOCATOR).expect("valid locator"),
            root.join("prj-conformance").join("export-7f3.mp4")
        );
    }

    #[test]
    fn captured_sources_ignore_later_close_media() {
        let host = Arc::new(NativeExportHost::new());
        let source = MediaSourceDescriptor {
            media_id: "media-1".into(),
            kind: MediaSourceKind::NativePath,
            locator: "/media/original.mp4".into(),
            mime_type: Some("video/mp4".into()),
            telemetry: None,
        };
        host.remember_media("session:media-1".into(), source.clone());
        let captured = host.capture_session_sources("session");
        // close_media removes the live entry while the submitted job is queued.
        host.forget_media("session:media-1");
        assert!(MediaSourceCatalog::Live(host.clone())
            .get("session:media-1")
            .is_none());
        let bound = MediaSourceCatalog::Captured(captured);
        assert_eq!(
            bound.get("session:media-1").expect("captured").locator,
            source.locator
        );
        assert_eq!(
            host.capture_session_sources("other-session").len(),
            0,
            "capture is scoped to the exporting session"
        );
    }

    #[tokio::test]
    async fn pool_success_keeps_the_exact_staged_bytes_for_the_committed_destination() {
        let root = test_stage_root();
        let locator = format!("prj-{}/export-commit.mp4", std::process::id());
        let config = Arc::new(
            resolve_with_root(
                MediaSourceKind::Pool,
                false,
                Some(locator.clone()),
                Some(root.clone()),
            )
            .expect("pool config"),
        );
        let stage_path = PathBuf::from(&config.output_path);
        std::fs::create_dir_all(stage_path.parent().expect("stage parent")).expect("stage dir");
        // The codec writes the staged file itself; the sink writes exactly the
        // same kind of bytes so the readback identity is exercised.
        let mut sink = FileSink::new(stage_path.clone());
        sink.bytes_on_begin = 4096;
        let sink = Arc::new(sink);
        let driver = Arc::new(NativeExportDriver::with_io(config.clone(), sink.clone()));
        let job = job_with_request(
            driver,
            2,
            request_at(MediaSourceKind::Pool, Some(locator.clone())),
        );
        let result = job.result().await.expect("job result");
        assert_eq!(
            result.status,
            rimecut_headless::ExportResultStatus::Succeeded
        );
        let output = result.output.expect("output");
        // The result keeps the canonical pool identity...
        assert_eq!(output.destination.kind, MediaSourceKind::Pool);
        assert_eq!(output.destination.locator, locator);
        assert_eq!(output.byte_length, 4096);
        // ...and the transport reads back exactly those bytes from the staged
        // file that the shared resolver names.
        let committed = resolve_pool_stage_path(&root, &locator).expect("resolve again");
        assert_eq!(committed, stage_path);
        let observed = std::fs::metadata(&committed).expect("staged output").len();
        assert_eq!(observed, output.byte_length);
        assert_eq!(
            std::fs::read(&committed).expect("read staged bytes"),
            vec![0x5a_u8; 4096]
        );
        assert!(
            committed.exists(),
            "successful staging is retained until the transport commits and releases it"
        );
        let _ = std::fs::remove_file(committed);
    }

    #[tokio::test]
    async fn pool_cancel_removes_only_this_jobs_partial_stage() {
        let root = test_stage_root();
        let directory = format!("prj-{}-cleanup", std::process::id());
        std::fs::create_dir_all(root.join(&directory)).expect("stage dir");
        let sibling = root.join(&directory).join("sibling.mp4");
        std::fs::write(&sibling, b"sibling-bytes").expect("sibling stage");
        let locator = format!("{directory}/cancelled.mp4");
        let config = Arc::new(
            resolve_with_root(
                MediaSourceKind::Pool,
                false,
                Some(locator.clone()),
                Some(root.clone()),
            )
            .expect("pool config"),
        );
        let stage_path = PathBuf::from(&config.output_path);
        let mut sink = FileSink::new(stage_path.clone());
        sink.bytes_on_begin = 256;
        sink.gate_first_frame = true;
        let first_frame = sink.first_frame.clone();
        let release_first_frame = sink.release_first_frame.clone();
        let sink = Arc::new(sink);
        let driver = Arc::new(NativeExportDriver::with_io(config, sink));
        let job = job_with_request(
            driver,
            2,
            request_at(MediaSourceKind::Pool, Some(locator.clone())),
        );
        let result_task = {
            let job = job.clone();
            tokio::spawn(async move { job.result().await })
        };
        first_frame.notified().await;
        assert!(stage_path.exists(), "the codec wrote a partial stage");
        let cancel_future = job.cancel();
        release_first_frame.notify_one();
        let result = result_task
            .await
            .expect("join export task")
            .expect("job result");
        cancel_future.await.expect("cancel completes");
        assert_eq!(
            result.status,
            rimecut_headless::ExportResultStatus::Cancelled
        );
        assert!(
            !stage_path.exists(),
            "cancellation removes only this job's partial stage output"
        );
        assert_eq!(
            std::fs::read(&sibling).expect("sibling survives"),
            b"sibling-bytes",
            "cleanup never touches another job's staged output"
        );
        let _ = std::fs::remove_dir_all(root.join(&directory));
    }

    #[tokio::test]
    async fn pool_cancel_during_finalize_removes_finished_stage_before_terminal() {
        let root = test_stage_root();
        let directory = format!("prj-{}-finalize-cancel", std::process::id());
        std::fs::create_dir_all(root.join(&directory)).expect("stage directory");
        let sibling = root.join(&directory).join("sibling.mp4");
        std::fs::write(&sibling, b"sibling-bytes").expect("sibling stage");
        let locator = format!("{directory}/cancelled.mp4");
        let config = Arc::new(
            resolve_with_root(
                MediaSourceKind::Pool,
                false,
                Some(locator.clone()),
                Some(root.clone()),
            )
            .expect("pool config"),
        );
        let stage_path = PathBuf::from(&config.output_path);
        let mut sink = FileSink::new(stage_path.clone());
        sink.bytes_on_begin = 256;
        sink.gate_finish = true;
        let entered = sink.finish_entered.clone();
        let release = sink.release_finish.clone();
        let sink = Arc::new(sink);
        let driver = Arc::new(NativeExportDriver::with_io(config, sink.clone()));
        let job = job_with_request(driver, 1, request_at(MediaSourceKind::Pool, Some(locator)));
        let running = {
            let job = job.clone();
            tokio::spawn(async move { job.result().await })
        };
        entered.notified().await;
        assert!(
            stage_path.exists(),
            "the sink has finished bytes before acknowledgement"
        );
        let cancellation = job.cancel();
        release.notify_one();
        let result = running.await.expect("join export").expect("export result");
        cancellation.await.expect("cancel drains");
        assert_eq!(
            result.status,
            rimecut_headless::ExportResultStatus::Cancelled
        );
        assert!(result.output.is_none());
        assert!(
            !stage_path.exists(),
            "cancelled finalize must not leave a completed pool stage"
        );
        assert!(sink.cancel_called.load(Ordering::Acquire));
        assert_eq!(
            std::fs::read(&sibling).expect("sibling survives"),
            b"sibling-bytes"
        );
        let _ = std::fs::remove_dir_all(root.join(&directory));
    }

    #[tokio::test]
    async fn pool_failure_removes_partial_stage_and_keeps_siblings() {
        let root = test_stage_root();
        let directory = format!("prj-{}-failure", std::process::id());
        std::fs::create_dir_all(root.join(&directory)).expect("stage dir");
        let sibling = root.join(&directory).join("sibling.mp4");
        std::fs::write(&sibling, b"sibling-bytes").expect("sibling stage");
        let locator = format!("{directory}/failed.mp4");
        let config = Arc::new(
            resolve_with_root(
                MediaSourceKind::Pool,
                false,
                Some(locator.clone()),
                Some(root.clone()),
            )
            .expect("pool config"),
        );
        let stage_path = PathBuf::from(&config.output_path);
        let mut sink = FileSink::new(stage_path.clone());
        sink.bytes_on_begin = 256;
        sink.fail_feed_after = Some(0);
        let sink = Arc::new(sink);
        let driver = Arc::new(NativeExportDriver::with_io(config, sink));
        let job = job_with_request(driver, 2, request_at(MediaSourceKind::Pool, Some(locator)));
        let result = job.result().await.expect("job result");
        assert_eq!(result.status, rimecut_headless::ExportResultStatus::Failed);
        assert!(
            !stage_path.exists(),
            "failed export leaves no partial stage"
        );
        assert_eq!(
            std::fs::read(&sibling).expect("sibling survives"),
            b"sibling-bytes"
        );
        let _ = std::fs::remove_dir_all(root.join(&directory));
    }

    #[test]
    fn explicit_encoder_config_wins_over_document_defaults() {
        let config = resolve(MediaSourceKind::NativePath, false).expect("config");
        assert_eq!(config.codec, "h264");
        assert_eq!(config.bitrate, 4_000_000);
        assert_eq!((config.width, config.height), (640, 360));
        assert_eq!(config.position_scale, 1.0);
        assert_eq!(config.output_kind, MediaSourceKind::NativePath);
    }

    #[test]
    fn video_texture_ids_are_rewritten_to_the_decoded_gpu_handle() {
        let mut frame = FrameDescriptor {
            width: 640,
            height: 360,
            clear: compositor::CanvasClearDescriptor {
                color: [0.0, 0.0, 0.0, 1.0],
            },
            items: vec![
                FrameItemDescriptor::Layer(LayerDescriptor {
                    texture_id: "source:main/a:0:video".into(),
                    transform: compositor::QuadTransformDescriptor {
                        center_x: 320.0,
                        center_y: 180.0,
                        width: 640.0,
                        height: 360.0,
                        rotation_degrees: 0.0,
                        flip_x: false,
                        flip_y: false,
                    },
                    opacity: 1.0,
                    blend_mode: compositor::BlendMode::Normal,
                    effect_pass_groups: Vec::new(),
                    masks: Vec::new(),
                    pre_transform_passes: Vec::new(),
                    globe: None,
                    motion: None,
                }),
                FrameItemDescriptor::Transition(compositor::TransitionDescriptor {
                    layer_a: LayerDescriptor {
                        texture_id: "source:main/a:0:video".into(),
                        transform: compositor::QuadTransformDescriptor {
                            center_x: 1.0,
                            center_y: 1.0,
                            width: 1.0,
                            height: 1.0,
                            rotation_degrees: 0.0,
                            flip_x: false,
                            flip_y: false,
                        },
                        opacity: 1.0,
                        blend_mode: compositor::BlendMode::Normal,
                        effect_pass_groups: Vec::new(),
                        masks: Vec::new(),
                        pre_transform_passes: Vec::new(),
                        globe: None,
                        motion: None,
                    },
                    layer_b: LayerDescriptor {
                        texture_id: "recipe:text".into(),
                        transform: compositor::QuadTransformDescriptor {
                            center_x: 1.0,
                            center_y: 1.0,
                            width: 1.0,
                            height: 1.0,
                            rotation_degrees: 0.0,
                            flip_x: false,
                            flip_y: false,
                        },
                        opacity: 1.0,
                        blend_mode: compositor::BlendMode::Normal,
                        effect_pass_groups: Vec::new(),
                        masks: Vec::new(),
                        pre_transform_passes: Vec::new(),
                        globe: None,
                        motion: None,
                    },
                    shader: "cross-dissolve".into(),
                    progress: 0.5,
                    uniforms: HashMap::new(),
                }),
            ],
            time: 0.0,
            frame_index: 0,
        };
        let mut aliases = HashMap::new();
        aliases.insert(
            "source:main/a:0:video".to_owned(),
            "native-texture-42".to_owned(),
        );
        rewrite_texture_ids(&mut frame, &aliases);
        match &frame.items[0] {
            FrameItemDescriptor::Layer(layer) => assert_eq!(layer.texture_id, "native-texture-42"),
            _ => panic!("layer"),
        }
        match &frame.items[1] {
            FrameItemDescriptor::Transition(transition) => {
                assert_eq!(transition.layer_a.texture_id, "native-texture-42");
                assert_eq!(transition.layer_b.texture_id, "recipe:text");
            }
            _ => panic!("transition"),
        }
    }

    fn video_texture(source_time: Option<Value>, local_time: i64) -> SceneFrameTexture {
        SceneFrameTexture {
            id: "source:main/track:element:0:video".into(),
            kind: "video".into(),
            occurrence_id: "main/track/element".into(),
            media_id: Some("media-1".into()),
            source_time,
            local_time,
            width: 640,
            height: 360,
            params: Map::new(),
            recipe: None,
            scene: None,
        }
    }

    #[test]
    fn fractional_retime_decodes_the_mapped_source_sample() {
        // Rust resolve emits fractional source ticks for retimed positions;
        // the decoder must receive the mapped source tick, not the timeline
        // tick. Truncating to i64 would fall back to `localTime` and decode a
        // completely different, untrimmed sample.
        let retimed = video_texture(Some(json!(4_321.75)), 9_999);
        assert_eq!(decoded_source_ticks(&retimed).expect("ticks"), 4_321.75);
        let trimmed = video_texture(Some(json!(120_000.5)), 0);
        assert_eq!(decoded_source_ticks(&trimmed).expect("ticks"), 120_000.5);
    }

    #[test]
    fn malformed_or_missing_video_source_time_is_rejected_not_local_time() {
        let missing = video_texture(None, 7_777);
        let error = decoded_source_ticks(&missing).expect_err("missing sourceTime");
        assert_eq!(error.code, EngineErrorCode::HostMessageInvalid);
        assert_eq!(
            error.detail.get("textureId").and_then(Value::as_str),
            Some("source:main/track:element:0:video")
        );
        assert!(
            error.message.contains("sourceTime"),
            "diagnostic names the malformed field: {}",
            error.message
        );
        let malformed = video_texture(Some(Value::String("4321.75".into())), 7_777);
        let error = decoded_source_ticks(&malformed).expect_err("malformed sourceTime");
        assert_eq!(error.code, EngineErrorCode::HostMessageInvalid);
    }

    #[test]
    fn two_materializer_owners_never_share_uploaded_texture_ids() {
        // Uploads are cached per materializer but land in one shared
        // RenderState; without an owner namespace session B overwrites
        // session A's pixels and disposing B deletes A's cached texture.
        let first = owner_texture_id("render:session-a", "recipe:text");
        let second = owner_texture_id("render:session-b", "recipe:text");
        assert_ne!(first, second);
        let exported = owner_texture_id("export:job-7", "recipe:text");
        assert_ne!(first, exported);
        assert_ne!(second, exported);
        // Every owner keeps the same authored resource distinct from every
        // other owner's, independently of the namespace spelling.
        assert_ne!(
            owner_texture_id("render:session-a", "source:main/a:0:video"),
            owner_texture_id("render:session-b", "source:main/a:0:video")
        );
    }

    #[test]
    fn owner_namespacing_rewrites_masks_and_effect_aux_references() {
        let mut aliases = HashMap::new();
        for (authored, owned) in [
            ("recipe:bg", "owner::recipe:bg"),
            ("mask:main/a", "owner::mask:main/a"),
            ("mask:main/b", "owner::mask:main/b"),
            ("mask:aux", "owner::mask:aux"),
        ] {
            aliases.insert(authored.to_owned(), owned.to_owned());
        }
        let transform = || compositor::QuadTransformDescriptor {
            center_x: 1.0,
            center_y: 1.0,
            width: 1.0,
            height: 1.0,
            rotation_degrees: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let pass = |aux: &str| effects::EffectPass {
            shader: "test".into(),
            uniforms: HashMap::new(),
            packed_params: None,
            frame_luma_weights: None,
            aux_texture_id: Some(aux.into()),
            lut3d_asset_id: None,
            bindings: HashMap::new(),
            op: effects::PassOp::Render,
            namespace: None,
            textures: Vec::new(),
            storage: Vec::new(),
            resources: Vec::new(),
            target: None,
            dispatch: None,
            copy: None,
            clear: None,
            packed_calibration: None,
            capture_id: None,
            readback: None,
            capture_only: false,
        };
        let mask = |id: &str| compositor::LayerMaskDescriptor {
            texture_id: id.into(),
            feather: 0.0,
            inverted: false,
        };
        let mut frame = FrameDescriptor {
            width: 640,
            height: 360,
            clear: compositor::CanvasClearDescriptor {
                color: [0.0, 0.0, 0.0, 1.0],
            },
            items: vec![
                FrameItemDescriptor::Layer(LayerDescriptor {
                    texture_id: "recipe:bg".into(),
                    transform: transform(),
                    opacity: 1.0,
                    blend_mode: compositor::BlendMode::Normal,
                    effect_pass_groups: vec![vec![pass("mask:aux")]],
                    masks: vec![mask("mask:main/a"), mask("mask:main/b")],
                    pre_transform_passes: vec![pass("mask:aux")],
                    globe: None,
                    motion: None,
                }),
                FrameItemDescriptor::SceneEffect {
                    effect_pass_groups: vec![vec![pass("mask:aux")]],
                    masks: vec![mask("mask:main/a"), mask("mask:main/b")],
                },
            ],
            time: 0.0,
            frame_index: 0,
        };
        rewrite_texture_ids(&mut frame, &aliases);
        let FrameItemDescriptor::Layer(layer) = &frame.items[0] else {
            panic!("layer")
        };
        assert_eq!(layer.texture_id, "owner::recipe:bg");
        assert_eq!(
            layer
                .masks
                .iter()
                .map(|mask| mask.texture_id.as_str())
                .collect::<Vec<_>>(),
            ["owner::mask:main/a", "owner::mask:main/b"],
            "mask references resolve to the owner namespace"
        );
        assert_eq!(
            layer.effect_pass_groups[0][0].aux_texture_id.as_deref(),
            Some("owner::mask:aux"),
            "effect aux references resolve to the owner namespace"
        );
        assert_eq!(
            layer.pre_transform_passes[0].aux_texture_id.as_deref(),
            Some("owner::mask:aux")
        );
        let FrameItemDescriptor::SceneEffect {
            effect_pass_groups,
            masks,
        } = &frame.items[1]
        else {
            panic!("scene effect")
        };
        assert_eq!(
            effect_pass_groups[0][0].aux_texture_id.as_deref(),
            Some("owner::mask:aux")
        );
        assert_eq!(
            masks
                .iter()
                .map(|mask| mask.texture_id.as_str())
                .collect::<Vec<_>>(),
            ["owner::mask:main/a", "owner::mask:main/b"]
        );
    }

    const TEST_FONT: &[u8] =
        include_bytes!("../../../../../rust/crates/compositor/tests/fixtures/NotoSans-Regular.ttf");

    fn rasterize_text_recipe(encoded: &str) -> Vec<u8> {
        let font = compositor::RasterizerFont::from_bytes(TEST_FONT).expect("test font");
        compositor::TextureRasterizer::rasterize_recipe_with_resources(encoded, None, Some(&font))
            .expect("shared rasterizer")
    }

    fn opaque_pixels(rgba: &[u8]) -> usize {
        rgba.chunks_exact(4).filter(|pixel| pixel[3] > 0).count()
    }

    #[test]
    fn complete_text_recipes_render_background_decoration_and_animation() {
        let texture: SceneFrameTexture = serde_json::from_value(json!({
            "id": "recipe:text",
            "kind": "text",
            "occurrenceId": "main/title",
            "localTime": 0,
            "width": 96,
            "height": 48,
            "params": {},
            "recipe": null
        }))
        .expect("texture");
        let base = json!({
            "kind": "text",
            "content": "Hi",
            "fontFamily": "Arial",
            "fontSizePx": 20.0,
            "fontWeight": "normal",
            "fontStyle": "normal",
            "textAlign": "center",
            "letterSpacing": 0.0,
            "lineHeightPx": 24.0,
            "color": "#ffffff",
            "x": 48.0,
            "y": 24.0
        });
        let encode = |recipe: &Value| {
            text_recipe_json(&texture, recipe.as_object().expect("recipe")).expect("text recipe")
        };
        let plain = rasterize_text_recipe(&encode(&base));
        assert!(opaque_pixels(&plain) > 0, "baseline glyphs rasterize");

        let mut decorated = base.clone();
        decorated["background"] = json!({
            "enabled": true,
            "color": "#102030",
            "paddingX": 12.0,
            "paddingY": 8.0,
            "offsetX": 0.0,
            "offsetY": 0.0,
            "cornerRadius": 4.0
        });
        let with_background = rasterize_text_recipe(&encode(&decorated));
        assert_ne!(
            with_background, plain,
            "an authored text background must paint pixels, not be dropped"
        );
        assert!(
            with_background
                .chunks_exact(4)
                .any(|pixel| pixel == [0x10u8, 0x20, 0x30, 0xff].as_slice()),
            "the authored background color appears in the raster"
        );

        let mut underlined = base.clone();
        underlined["textDecoration"] = json!("underline");
        let with_decoration = rasterize_text_recipe(&encode(&underlined));
        assert_ne!(
            with_decoration, plain,
            "authored text decoration must paint pixels"
        );

        let mut animated = base.clone();
        animated["textAnimation"] = json!({
            "entrance": {
                "type": "fade-per-char",
                "duration": 480.0,
                "stagger": 0.0,
                "unit": "character",
                "easing": [0.0, 0.0, 1.0, 1.0]
            }
        });
        animated["elementDuration"] = json!(480.0);
        animated["localTime"] = json!(0.0);
        let at_start = rasterize_text_recipe(&encode(&animated));
        animated["localTime"] = json!(480.0);
        let at_end = rasterize_text_recipe(&encode(&animated));
        assert!(
            opaque_pixels(&at_start) < opaque_pixels(&at_end),
            "authored animation timing must reach the shared rasterizer"
        );
    }

    #[test]
    fn bitrate_above_u32_protocol_limit_is_rejected_before_sink_begin() {
        let mut request = request_at(MediaSourceKind::NativePath, None);
        if let Some(config) = request
            .encoder_config
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            config.insert(
                "bitrate".into(),
                Value::from(u64::from(u32::MAX) + 1_000_000),
            );
        }
        let snapshot = document_json("unused", false);
        let error = resolve_native_export_config(
            &request,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            None,
        )
        .expect_err("bitrate exceeding u32 protocol limit must fail upfront");
        assert_eq!(error.code, EngineErrorCode::ExportFailed);
        assert!(error.message.contains("32-bit"));
    }

    #[tokio::test]
    async fn multi_cut_export_closes_inactive_media_decoders_and_releases_video_textures_per_frame()
    {
        let path = std::env::temp_dir().join(format!(
            "rimecut-export-multicut-{}.mp4",
            std::process::id()
        ));
        let path_text = path.to_string_lossy().into_owned();
        let mut config =
            resolve_at(MediaSourceKind::NativePath, false, Some(path_text.clone())).expect("cfg");
        config.media_is_video.insert("media-a".into(), true);
        config.media_is_video.insert("media-b".into(), true);
        let config = Arc::new(config);

        let mut sources = HashMap::new();
        for (id, file) in [("media-a", "/tmp/a.mp4"), ("media-b", "/tmp/b.mp4")] {
            sources.insert(
                format!("session:{id}"),
                MediaSourceDescriptor {
                    media_id: id.into(),
                    kind: MediaSourceKind::NativePath,
                    locator: file.into(),
                    mime_type: Some("video/mp4".into()),
                    telemetry: None,
                },
            );
        }

        let render_state = RenderState::new();
        let has_gpu = pollster::block_on(async {
            let instance = gpu::GpuContext::create_instance().await;
            gpu::GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .ok()
        .map(|context| {
            #[cfg(target_os = "windows")]
            render_state.windows_publications.bind_context(&context);
            *render_state.gpu.lock() =
                Some(crate::rendering::state::RenderRuntime::from_context_for_test(context));
            true
        })
        .unwrap_or(false);

        let events: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let state_for_codec = render_state.clone();
        let events_for_codec = events.clone();
        let out_for_codec = path.clone();
        let codec = NativeCodecClient::Test(Arc::new(move |command, payload| match command {
            "codec_capabilities" => Ok(json!({
                "encode": {
                    "available": true,
                    "codecs": ["h264"],
                    "containers": ["mp4"]
                }
            })),
            "export_begin" => {
                events_for_codec.lock().push("export_begin".into());
                let target = payload
                    .get("config")
                    .and_then(|cfg| cfg.get("outputPath"))
                    .and_then(Value::as_str)
                    .map(PathBuf::from)
                    .unwrap_or_else(|| out_for_codec.clone());
                std::fs::write(&target, [0x11_u8; 64]).map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
            "media_open" => {
                let id = payload["mediaId"].as_str().unwrap_or_default();
                events_for_codec.lock().push(format!("open:{id}"));
                Ok(json!({
                    "width": 16,
                    "height": 16,
                    "durationSecs": 2.0,
                    "frameRate": 30.0,
                    "videoTrackCount": 1
                }))
            }
            "media_decode_frame" => {
                let id = payload["mediaId"].as_str().unwrap_or_default();
                let tex_id = format!("video:{id}:frame:0");
                events_for_codec.lock().push(format!("decode:{id}"));
                let mut guard = state_for_codec.gpu.lock();
                if let Some(runtime) = guard.as_mut() {
                    let texture = runtime.context.create_render_texture(16, 16, "test-video");
                    runtime
                        .compositor
                        .upsert_texture(tex_id.clone(), texture, 16, 16);
                }
                Ok(json!({
                    "textureId": tex_id,
                    "timestampSecs": 0.0
                }))
            }
            "export_feed_frame" => {
                events_for_codec.lock().push("feed".into());
                Ok(Value::Null)
            }
            "media_close" => {
                let id = payload["mediaId"].as_str().unwrap_or_default();
                events_for_codec.lock().push(format!("close:{id}"));
                Ok(Value::Null)
            }
            "export_finish" => {
                events_for_codec.lock().push("export_finish".into());
                Ok(Value::Null)
            }
            "export_cancel" => {
                events_for_codec.lock().push("export_cancel".into());
                let _ = std::fs::remove_file(&out_for_codec);
                Ok(Value::Null)
            }
            other => Err(format!("unexpected test command: {other}")),
        }));

        let io = NativeExportIo::with_codec(config.clone(), sources, codec, render_state.clone());
        io.begin(&config).await.expect("begin export");

        let make_frame = |tex_id: &str| FrameDescriptor {
            width: 640,
            height: 360,
            clear: compositor::CanvasClearDescriptor {
                color: [0.0, 0.0, 0.0, 1.0],
            },
            items: vec![FrameItemDescriptor::Layer(LayerDescriptor {
                texture_id: tex_id.into(),
                transform: compositor::QuadTransformDescriptor {
                    center_x: 320.0,
                    center_y: 180.0,
                    width: 640.0,
                    height: 360.0,
                    rotation_degrees: 0.0,
                    flip_x: false,
                    flip_y: false,
                },
                opacity: 1.0,
                blend_mode: compositor::BlendMode::Normal,
                effect_pass_groups: Vec::new(),
                masks: Vec::new(),
                pre_transform_passes: Vec::new(),
                globe: None,
                motion: None,
            })],
            time: 0.0,
            frame_index: 0,
        };

        // Frame 0 uses cut-a@media-a.
        let cut_a = SceneFrameTexture {
            id: "source:cut-a".into(),
            kind: "video".into(),
            occurrence_id: "main/cut-a".into(),
            media_id: Some("media-a".into()),
            source_time: Some(json!(0.0)),
            local_time: 0,
            width: 16,
            height: 16,
            params: Map::new(),
            recipe: None,
            scene: None,
        };
        let mut frame0 = make_frame("source:cut-a");
        io.materialize(&[cut_a], &mut frame0)
            .await
            .expect("materialize frame 0");
        io.feed(&frame0, 0.0).await.expect("feed frame 0");
        if has_gpu {
            let mut guard = render_state.gpu.lock();
            assert!(
                guard
                    .as_mut()
                    .expect("runtime")
                    .compositor
                    .reusable_texture("video:export:job:main/cut-a@media-a:frame:0", 16, 16)
                    .is_some(),
                "active cut texture stays live while its cut is still active"
            );
        }

        // Frame 1 advances to cut-b@media-b; cut-a must close and release its GPU texture
        // immediately after frame 1 is fed, without waiting for export_finish.
        let cut_b = SceneFrameTexture {
            id: "source:cut-b".into(),
            kind: "video".into(),
            occurrence_id: "main/cut-b".into(),
            media_id: Some("media-b".into()),
            source_time: Some(json!(0.0)),
            local_time: 0,
            width: 16,
            height: 16,
            params: Map::new(),
            recipe: None,
            scene: None,
        };
        let mut frame1 = make_frame("source:cut-b");
        io.materialize(&[cut_b], &mut frame1)
            .await
            .expect("materialize frame 1");
        io.feed(&frame1, 1.0).await.expect("feed frame 1");
        if has_gpu {
            let mut guard = render_state.gpu.lock();
            let runtime = guard.as_mut().expect("runtime");
            assert!(
                runtime
                    .compositor
                    .reusable_texture("video:export:job:main/cut-a@media-a:frame:0", 16, 16)
                    .is_none(),
                "finished cut's decoded GPU texture must be released mid-export"
            );
            assert!(
                runtime
                    .compositor
                    .reusable_texture("video:export:job:main/cut-b@media-b:frame:0", 16, 16)
                    .is_some(),
                "active cut's decoded GPU texture remains live"
            );
        }

        io.finish().await.expect("finish export");
        let _ = std::fs::remove_file(&path);
        if has_gpu {
            let mut guard = render_state.gpu.lock();
            let runtime = guard.as_mut().expect("runtime");
            assert!(
                runtime
                    .compositor
                    .reusable_texture("video:export:job:main/cut-b@media-b:frame:0", 16, 16)
                    .is_none(),
                "final cut's decoded GPU texture must be released on export finish"
            );
            let _ = runtime.context.device().poll(gpu::wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(std::time::Duration::from_secs(5)),
            });
        }
        assert_eq!(
            *events.lock(),
            vec![
                "export_begin",
                "open:export:job:main/cut-a@media-a",
                "decode:export:job:main/cut-a@media-a",
                "feed",
                "open:export:job:main/cut-b@media-b",
                "decode:export:job:main/cut-b@media-b",
                "feed",
                "close:export:job:main/cut-a@media-a",
                "export_finish",
                "close:export:job:main/cut-b@media-b",
            ]
        );
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_planar_publications_drain_across_multi_video_frames_nested_scenes_and_session_render(
    ) -> Result<(), String> {
        use gpu::{wgpu, GpuContext};
        use rimecut_plugin_api::{
            ExternalTextureImportV1, EXTERNAL_COLOR_SPACE_BT709_LIMITED,
            EXTERNAL_PIXEL_FORMAT_NV12, EXTERNAL_TEXTURE_HANDLE_D3D12_RESOURCE,
            EXTERNAL_TEXTURE_IMPORT_ABI_VERSION,
        };
        use std::ffi::c_void;
        use std::sync::atomic::AtomicU64;
        use windows::core::Interface;
        use windows::Win32::Graphics::Direct3D12::{
            ID3D12CommandQueue, ID3D12Fence, D3D12_FENCE_FLAG_NONE,
        };

        struct DrainTestRelease {
            submitted: ID3D12Fence,
            consumer: ID3D12Fence,
            value: u64,
        }

        unsafe extern "C" fn drain_test_release_cb(
            ctx: *mut c_void,
            host_queue: *mut c_void,
            _status: u32,
        ) {
            // SAFETY: allocated with `Box::into_raw` on enqueue.
            let state = unsafe { Box::from_raw(ctx.cast::<DrainTestRelease>()) };
            unsafe {
                if !host_queue.is_null() {
                    if let Some(queue) = ID3D12CommandQueue::from_raw_borrowed(&host_queue) {
                        let _ = queue.Signal(&state.consumer, state.value);
                    }
                }
                let _ = state.submitted.Signal(state.value);
            }
        }

        let Ok(context) = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        }) else {
            return Ok(());
        };
        if context.backend() != wgpu::Backend::Dx12 {
            return Ok(());
        }

        let nv12_texture = context.device().create_texture(&wgpu::TextureDescriptor {
            label: Some("export-planar-drain-test"),
            size: wgpu::Extent3d {
                width: 64,
                height: 64,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::NV12,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        // SAFETY: `context` and `nv12_texture` remain alive for the entire test, so the
        // extracted DX12 device, resource, and created fences stay valid across callbacks.
        let (resource, submitted, consumer) = unsafe {
            let device = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 HAL device required")?
                .raw_device()
                .clone();
            let resource = nv12_texture
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 HAL texture required")?
                .raw_resource()
                .clone();
            let submitted: ID3D12Fence = device
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .map_err(|e| e.to_string())?;
            let consumer: ID3D12Fence = device
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .map_err(|e| e.to_string())?;
            (resource, submitted, consumer)
        };

        let render_state = RenderState::new();
        render_state.windows_publications.bind_context(&context);
        *render_state.gpu.lock() =
            Some(crate::rendering::state::RenderRuntime::from_context_for_test(context));

        let mut sources = HashMap::new();
        let mut media_is_video = HashMap::new();
        for index in 0..11 {
            let id = format!("vid-{index}");
            sources.insert(
                format!("session:{id}"),
                MediaSourceDescriptor {
                    media_id: id.clone(),
                    kind: MediaSourceKind::NativePath,
                    locator: format!("C:/fixtures/{id}.mp4"),
                    mime_type: Some("video/mp4".into()),
                    telemetry: None,
                },
            );
            media_is_video.insert(id, true);
        }

        let next_gen = Arc::new(AtomicU64::new(1));
        let state_for_codec = render_state.clone();
        let gen_for_codec = next_gen.clone();
        let resource_for_codec = resource.clone();
        let submitted_for_codec = submitted.clone();
        let consumer_for_codec = consumer.clone();
        let codec = NativeCodecClient::Test(Arc::new(move |command, payload| match command {
            "media_open" => Ok(json!({
                "width": 64,
                "height": 64,
                "durationSecs": 1.0,
                "frameRate": 30.0,
                "videoTrackCount": 1
            })),
            "media_decode_frame" => {
                let id = payload["mediaId"].as_str().unwrap_or_default();
                let tex_id = format!("video:{id}:frame:0");
                let generation = gen_for_codec.fetch_add(1, Ordering::Relaxed);
                let release_ctx = Box::into_raw(Box::new(DrainTestRelease {
                    submitted: submitted_for_codec.clone(),
                    consumer: consumer_for_codec.clone(),
                    value: generation,
                }));
                state_for_codec.windows_publications.enqueue_external(
                    tex_id.clone(),
                    ExternalTextureImportV1 {
                        abi_version: EXTERNAL_TEXTURE_IMPORT_ABI_VERSION,
                        handle_kind: EXTERNAL_TEXTURE_HANDLE_D3D12_RESOURCE,
                        pixel_format: EXTERNAL_PIXEL_FORMAT_NV12,
                        color_space: EXTERNAL_COLOR_SPACE_BT709_LIMITED,
                        generation,
                        primary_handle: resource_for_codec.as_raw() as usize as u64,
                        secondary_handle: 0,
                        array_layer: 0,
                        flags: 0,
                        optional_gpu_wait_fence: 0,
                        gpu_wait_fence_value: 0,
                        release_ctx: release_ctx.cast::<c_void>(),
                        release_fn: Some(drain_test_release_cb),
                    },
                    64,
                    64,
                )?;
                Ok(json!({ "textureId": tex_id, "timestampSecs": 0.0 }))
            }
            "media_close" => Ok(Value::Null),
            other => Err(format!("unexpected command: {other}")),
        }));

        let materializer = NativeResourceMaterializer::with_codec(
            MediaSourceCatalog::Captured(sources),
            codec,
            render_state.clone(),
            "session",
            media_is_video,
            "export:job-win",
            "export",
        );

        let make_layer = |tex_id: &str| {
            FrameItemDescriptor::Layer(LayerDescriptor {
                texture_id: tex_id.into(),
                transform: compositor::QuadTransformDescriptor {
                    center_x: 32.0,
                    center_y: 32.0,
                    width: 64.0,
                    height: 64.0,
                    rotation_degrees: 0.0,
                    flip_x: false,
                    flip_y: false,
                },
                opacity: 1.0,
                blend_mode: compositor::BlendMode::Normal,
                effect_pass_groups: Vec::new(),
                masks: Vec::new(),
                pre_transform_passes: Vec::new(),
                globe: None,
                motion: None,
            })
        };

        // 1. Ten video layers (> MAX_PENDING_PUBLICATIONS = 8) plus one nested scene
        // containing an eleventh planar-decoded video layer must materialize and render
        // offscreen without overflowing the 8-slot publication ring or missing textures.
        let mut textures = Vec::new();
        let mut items = Vec::new();
        for index in 0..10 {
            let id = format!("source:layer-{index}");
            textures.push(SceneFrameTexture {
                id: id.clone(),
                kind: "video".into(),
                occurrence_id: format!("main/occ-{index}"),
                media_id: Some(format!("vid-{index}")),
                source_time: Some(json!(0.0)),
                local_time: 0,
                width: 64,
                height: 64,
                params: Map::new(),
                recipe: None,
                scene: None,
            });
            items.push(make_layer(&id));
        }
        let nested_video_id = "source:nested-vid";
        textures.push(SceneFrameTexture {
            id: "scene:nested".into(),
            kind: "scene".into(),
            occurrence_id: "main/template-1".into(),
            media_id: None,
            source_time: None,
            local_time: 0,
            width: 64,
            height: 64,
            params: Map::new(),
            recipe: None,
            scene: Some(Box::new(rimecut_timeline::scene_frame::SceneFrameOutput {
                frame: FrameDescriptor {
                    width: 64,
                    height: 64,
                    clear: compositor::CanvasClearDescriptor {
                        color: [0.0, 0.0, 0.0, 1.0],
                    },
                    items: vec![make_layer(nested_video_id)],
                    time: 0.0,
                    frame_index: 0,
                },
                textures: vec![SceneFrameTexture {
                    id: nested_video_id.into(),
                    kind: "video".into(),
                    occurrence_id: "template/occ-10".into(),
                    media_id: Some("vid-10".into()),
                    source_time: Some(json!(0.0)),
                    local_time: 0,
                    width: 64,
                    height: 64,
                    params: Map::new(),
                    recipe: None,
                    scene: None,
                }],
                audio: Vec::new(),
                diagnostics: Vec::new(),
            })),
        });
        items.push(make_layer("scene:nested"));

        let mut frame = FrameDescriptor {
            width: 64,
            height: 64,
            clear: compositor::CanvasClearDescriptor {
                color: [0.0, 0.0, 0.0, 1.0],
            },
            items,
            time: 0.0,
            frame_index: 0,
        };
        let mut report = MaterializeReport::default();
        materializer
            .materialize_into(&textures, &mut frame, &mut report)
            .await
            .map_err(|e| e.to_string())?;
        assert_eq!(report.media_occurrences.len(), 11);

        // 2. Also verify NativeSessionRenderDriver::render_texture drains a newly
        // enqueued planar publication before calling render_frame_to_texture.
        let direct_tex_id = "video:render:session:direct@vid-0:frame:0";
        let direct_gen = next_gen.fetch_add(1, Ordering::Relaxed);
        let direct_ctx = Box::into_raw(Box::new(DrainTestRelease {
            submitted: submitted.clone(),
            consumer: consumer.clone(),
            value: direct_gen,
        }));
        render_state.windows_publications.enqueue_external(
            direct_tex_id.into(),
            ExternalTextureImportV1 {
                abi_version: EXTERNAL_TEXTURE_IMPORT_ABI_VERSION,
                handle_kind: EXTERNAL_TEXTURE_HANDLE_D3D12_RESOURCE,
                pixel_format: EXTERNAL_PIXEL_FORMAT_NV12,
                color_space: EXTERNAL_COLOR_SPACE_BT709_LIMITED,
                generation: direct_gen,
                primary_handle: resource.as_raw() as usize as u64,
                secondary_handle: 0,
                array_layer: 0,
                flags: 0,
                optional_gpu_wait_fence: 0,
                gpu_wait_fence_value: 0,
                release_ctx: direct_ctx.cast::<c_void>(),
                release_fn: Some(drain_test_release_cb),
            },
            64,
            64,
        )?;
        let direct_frame = FrameDescriptor {
            width: 64,
            height: 64,
            clear: compositor::CanvasClearDescriptor {
                color: [0.0, 0.0, 0.0, 1.0],
            },
            items: vec![make_layer(direct_tex_id)],
            time: 0.0,
            frame_index: 1,
        };
        let rendered = super::super::render_driver::NativeSessionRenderDriver::render_texture(
            &render_state,
            &direct_frame,
        )
        .map_err(|e| e.to_string())?;
        assert_eq!((rendered.width(), rendered.height()), (64, 64));

        // 3. Closing open media and releasing uploaded textures must remove all
        // export-owned planar generations and textures.
        materializer.release_textures();
        materializer.close_open_media().await;
        render_state.release_textures([direct_tex_id]);
        {
            let guard = render_state.gpu.lock();
            let runtime = guard.as_ref().ok_or("runtime missing")?;
            let _ = runtime.context.device().poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(std::time::Duration::from_secs(5)),
            });
            assert!(
                runtime.planar_generations.is_empty(),
                "planar_generations must be cleared when media occurrences close: {:?}",
                runtime.planar_generations
            );
        }
        let _ = &nv12_texture;
        Ok(())
    }

    #[test]
    fn ios_content_uri_destination_stages_to_local_mp4_path() {
        let mut request = request_at(
            MediaSourceKind::ContentUri,
            Some("photos://library/export".into()),
        );
        request.job_id = "job-ios/42".into();
        let snapshot = document_json("unused", false);
        let root = test_stage_root();
        let config = resolve_native_export_config_with_options(
            &request,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            Some(&root),
            None,
            true,
        )
        .expect("iOS ContentUri stages locally");
        assert_eq!(config.output_kind, MediaSourceKind::ContentUri);
        assert!(config.output_path.ends_with("job-ios_42.mp4"));
        assert!(!config.output_path.starts_with("photos://"));
    }

    #[tokio::test]
    async fn bound_audio_bridge_feeds_rca1_packets_or_falls_back_without_audio_mux() {
        let mut request = request_at(MediaSourceKind::NativePath, None);
        if let Some(cfg) = request
            .encoder_config
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            cfg.insert("includeAudio".into(), Value::Bool(true));
        }
        let snapshot = document_json("unused", true);
        let config = Arc::new(
            resolve_native_export_config_with_options(
                &request,
                &plan(2),
                &snapshot,
                "org.rimecut.native-windows",
                None,
                Some(2),
                false,
            )
            .expect("bound host audio channels accepted"),
        );
        assert!(config.include_audio);
        assert_eq!(config.audio_channels, 2);

        // 1. Codec without audioMux (e.g. Android) falls back to public-web.
        let no_mux_io = NativeExportIo::with_codec_and_audio(
            config.clone(),
            HashMap::new(),
            NativeCodecClient::Test(Arc::new(|command, _| match command {
                "codec_capabilities" => Ok(json!({
                    "encode": {
                        "available": true,
                        "codecs": ["h264"],
                        "containers": ["mp4"],
                        "audioMux": false,
                    }
                })),
                other => Err(format!("unexpected command {other}")),
            })),
            crate::rendering::state::RenderState::new(),
            Some(Arc::new(ExportAudioBridge::default())),
        );
        let error = no_mux_io
            .begin(&config)
            .await
            .expect_err("audioMux=false must reject");
        assert!(is_public_web_fallback(&error));

        // 2. Codec with audioMux=true forwards validated RCA1 envelopes.
        let bridge = Arc::new(ExportAudioBridge::default());
        let bridge_for_cb = bridge.clone();
        bridge
            .bind(
                config.request.session_id.clone(),
                config.request.job_id.clone(),
                2,
                Arc::new(move |req| {
                    let bridge = bridge_for_cb.clone();
                    Box::pin(async move {
                        let mut packet = Vec::new();
                        packet.extend_from_slice(b"RCA1");
                        packet.extend_from_slice(&1u32.to_le_bytes());
                        packet.extend_from_slice(&req.sample_rate.to_le_bytes());
                        packet.extend_from_slice(&2u32.to_le_bytes());
                        packet.extend_from_slice(&(req.sample_count as u32).to_le_bytes());
                        for _ in 0..(req.sample_count * 2) {
                            packet.extend_from_slice(&0.25f32.to_le_bytes());
                        }
                        bridge.complete(&req.session_id, &req.job_id, &req.request_id, Ok(packet))
                    })
                }),
            )
            .expect("bind audio");
        let observed = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let observed_cb = observed.clone();
        let mux_io = NativeExportIo::with_codec_and_audio(
            config.clone(),
            HashMap::new(),
            NativeCodecClient::Test(Arc::new(move |command, payload| {
                observed_cb.lock().push((command.to_owned(), payload));
                match command {
                    "codec_capabilities" => Ok(json!({
                        "encode": {
                            "available": true,
                            "codecs": ["h264"],
                            "containers": ["mp4"],
                            "audioMux": true,
                        }
                    })),
                    "export_begin" | "export_feed_audio_binary_v1" | "export_finish" => {
                        Ok(Value::Null)
                    }
                    other => Err(format!("unexpected command {other}")),
                }
            })),
            crate::rendering::state::RenderState::new(),
            Some(bridge),
        );
        mux_io.begin(&config).await.expect("begin with audio");
        mux_io
            .feed_audio(0, 4, config.audio_sample_rate)
            .await
            .expect("feed audio window");
        let calls = observed.lock().clone();
        assert!(calls.iter().any(|(cmd, payload)| cmd == "export_begin"
            && payload["config"]["includeAudio"] == Value::Bool(true)));
        assert!(calls.iter().any(|(cmd, payload)| {
            cmd == "export_feed_audio_binary_v1"
                && payload["magic"] == Value::String("RCA1".into())
                && payload["byteLength"] == Value::from(20 + 4 * 2 * 4)
        }));
    }

    #[test]
    fn explicit_web_backend_falls_back_preserving_session_providers() {
        let mut request = request_at(MediaSourceKind::NativePath, None);
        if let Some(cfg) = request
            .encoder_config
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            cfg.insert("backend".into(), Value::String("web".into()));
        }
        let snapshot = document_json("unused", false);
        let error = resolve_native_export_config_with_options(
            &request,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            None,
            None,
            false,
        )
        .expect_err("explicit web backend must defer to public Web export");
        assert!(is_public_web_fallback(&error));
        assert!(should_preserve_session_providers(&error));
    }

    #[test]
    fn explicit_native_backend_allows_native_export_with_web_decode_session() {
        let mut request = request_at(MediaSourceKind::NativePath, None);
        if let Some(cfg) = request
            .encoder_config
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            cfg.remove("width");
            cfg.remove("height");
            cfg.insert("backend".into(), Value::String("native".into()));
            cfg.insert("resolutionHeight".into(), Value::from(2160));
        }
        let mut snapshot = document_json("unused", false);
        snapshot["providers"] = json!({
            "runtime.media.codec/v1": {
                "providerId": "org.rimecut.web-codecs",
                "capabilityVersion": "v1"
            },
            "runtime.gpu.device/v1": {
                "providerId": "org.rimecut.web-gpu",
                "capabilityVersion": "v1"
            }
        });
        snapshot["renderSettings"]["width"] = json!(3840);
        snapshot["renderSettings"]["height"] = json!(1920);
        let config = resolve_native_export_config_with_options(
            &request,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            None,
            None,
            false,
        )
        .expect("explicit native encode backend succeeds while decode stays Web");
        assert_eq!((config.width, config.height), (3840, 1920));
    }

    #[tokio::test]
    async fn panoramic_scene_uses_host_frame_bridge_instead_of_public_web_fallback() {
        let mut request = request_at(MediaSourceKind::NativePath, None);
        if let Some(cfg) = request
            .encoder_config
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            cfg.remove("width");
            cfg.remove("height");
            cfg.insert("resolutionHeight".into(), Value::from(2160));
            cfg.insert("backend".into(), Value::from("native"));
        }
        let mut snapshot = document_json("unused", false);
        snapshot["renderSettings"]["width"] = json!(3840);
        snapshot["renderSettings"]["height"] = json!(1920);
        snapshot["media"] = json!([{
            "mediaId": "pano-clip",
            "descriptorVersion": 1,
            "metadata": {
                "type": "video",
                "width": 3840,
                "height": 3840,
                "panoramic": {
                    "projection": "fisheye",
                    "needsStitching": true
                }
            }
        }]);
        snapshot["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{
            "id": "el-pano",
            "type": "video",
            "mediaId": "pano-clip",
            "startTime": 0,
            "duration": 120_000,
            "trimStart": 0,
            "trimEnd": 0,
            "params": {
                "panorama.mode": "erp",
                "panorama.stitchMode": "direct"
            }
        }]);
        let export_plan = plan(1);
        let config = Arc::new(
            resolve_native_export_config_with_options(
                &request,
                &export_plan,
                &snapshot,
                "org.rimecut.native-windows",
                None,
                None,
                false,
            )
            .expect("resolve panoramic export config"),
        );
        let frame_bridge = Arc::new(ExportFrameBridge::default());
        let bridge_cb = frame_bridge.clone();
        let host_requests = Arc::new(Mutex::new(Vec::<(i64, u32, u32)>::new()));
        let host_requests_cb = host_requests.clone();
        frame_bridge
            .bind(
                config.request.session_id.clone(),
                config.request.job_id.clone(),
                Arc::new(move |req| {
                    let bridge = bridge_cb.clone();
                    let recorded = host_requests_cb.clone();
                    Box::pin(async move {
                        recorded
                            .lock()
                            .push((req.frame_index, req.width, req.height));
                        bridge.complete(
                            &req.session_id,
                            &req.job_id,
                            &req.request_id,
                            Ok(serde_json::from_value(json!({
                                "frame": {
                                    "width": req.width,
                                    "height": req.height,
                                    "clear": { "color": [0.0, 0.0, 0.0, 1.0] },
                                    "items": [],
                                    "time": 0.0,
                                    "frameIndex": req.frame_index
                                },
                                "textures": []
                            }))
                            .expect("portable prepared frame")),
                        )
                    })
                }),
            )
            .expect("bind frame bridge");
        let fed_frames = Arc::new(Mutex::new(Vec::<Value>::new()));
        let fed_frames_cb = fed_frames.clone();
        let io = Arc::new(NativeExportIo::with_codec_and_bridges(
            config.clone(),
            HashMap::new(),
            NativeCodecClient::Test(Arc::new(move |command, payload| match command {
                "codec_capabilities" => Ok(json!({
                    "encode": {
                        "available": true,
                        "codecs": ["h264"],
                        "containers": ["mp4"],
                        "audioMux": true
                    }
                })),
                "export_begin" | "export_finish" => Ok(Value::Null),
                "export_feed_frame" => {
                    fed_frames_cb.lock().push(payload["frame"].clone());
                    Ok(Value::Null)
                }
                other => Err(format!("unexpected command {other}")),
            })),
            crate::rendering::state::RenderState::new(),
            None,
            Some(frame_bridge),
        ));
        let driver = NativeExportDriver::with_io(config.clone(), io);
        driver
            .initialize(&snapshot)
            .await
            .expect("initialize panoramic export");
        driver
            .drive(
                ExportStep::Frame {
                    index: 0,
                    ticks: 0,
                    pts_us: 0,
                    duration_us: 33_333,
                },
                &snapshot,
            )
            .await
            .expect("panoramic frame must complete via host frame bridge");
        assert_eq!(*host_requests.lock(), vec![(0, 3840, 1920)]);
        assert_eq!(fed_frames.lock().len(), 1);
        assert_eq!(fed_frames.lock()[0]["width"], 3840);
        assert_eq!(fed_frames.lock()[0]["height"], 1920);
        assert!(config.uses_host_frame_preparation);
        assert!(config.strict_native_backend);
    }

    #[tokio::test]
    async fn panoramic_web_decode_with_resolved_native_provider_succeeds_through_export_job() {
        use rimecut_headless::ExportJob;

        let output_path = std::env::temp_dir().join(format!(
            "rimecut-export-pano-web-decode-native-encode-{}.mp4",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&output_path);
        let output_path_text = output_path.to_string_lossy().into_owned();
        let mut request = request_at(MediaSourceKind::NativePath, Some(output_path_text.clone()));
        if let Some(cfg) = request
            .encoder_config
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            cfg.remove("width");
            cfg.remove("height");
            cfg.insert("resolutionHeight".into(), Value::from(2160));
            cfg.insert("backend".into(), Value::from("org.rimecut.native-windows"));
            cfg.insert("format".into(), Value::from("mp4-hevc"));
        }
        let mut snapshot = document_json("unused", false);
        snapshot["providers"] = json!({
            "runtime.media.codec/v1": {
                "providerId": "org.rimecut.web-codec",
                "capabilityVersion": "v1"
            },
            "runtime.gpu.device/v1": {
                "providerId": "org.rimecut.web-gpu",
                "capabilityVersion": "v1"
            }
        });
        snapshot["renderSettings"]["width"] = json!(7680);
        snapshot["renderSettings"]["height"] = json!(3840);
        snapshot["media"] = json!([{
            "mediaId": "pano-8k",
            "descriptorVersion": 1,
            "metadata": {
                "type": "video",
                "width": 7680,
                "height": 3840,
                "panoramic": {
                    "projection": "equirectangular"
                }
            }
        }]);
        snapshot["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{
            "id": "el-pano-8k",
            "type": "video",
            "mediaId": "pano-8k",
            "startTime": 0,
            "duration": 120_000,
            "trimStart": 0,
            "trimEnd": 0,
            "params": {
                "panorama.mode": "rectilinear",
                "panorama.pan": 45.0,
                "panorama.tilt": -10.0,
                "panorama.fov": 90.0
            }
        }]);
        let export_plan = plan(1);
        let config = Arc::new(
            resolve_native_export_config_with_options(
                &request,
                &export_plan,
                &snapshot,
                "org.rimecut.native-windows",
                None,
                None,
                false,
            )
            .expect("resolve concrete native export config on Web-decoded document"),
        );
        let frame_bridge = Arc::new(ExportFrameBridge::default());
        let bridge_cb = frame_bridge.clone();
        frame_bridge
            .bind(
                config.request.session_id.clone(),
                config.request.job_id.clone(),
                Arc::new(move |req| {
                    let bridge = bridge_cb.clone();
                    Box::pin(async move {
                        bridge.complete(
                            &req.session_id,
                            &req.job_id,
                            &req.request_id,
                            Ok(serde_json::from_value(json!({
                                "frame": {
                                    "width": req.width,
                                    "height": req.height,
                                    "clear": { "color": [0.0, 0.0, 0.0, 1.0] },
                                    "items": [],
                                    "time": 0.0,
                                    "frameIndex": req.frame_index
                                },
                                "textures": []
                            }))
                            .expect("portable prepared frame")),
                        )
                    })
                }),
            )
            .expect("bind frame bridge");
        let output_for_sink = Arc::new(Mutex::new(output_path.clone()));
        let output_for_codec = output_for_sink.clone();
        let io = Arc::new(NativeExportIo::with_codec_and_bridges(
            config.clone(),
            HashMap::new(),
            NativeCodecClient::Test(Arc::new(move |command, payload| match command {
                "codec_capabilities" => Ok(json!({
                    "encode": {
                        "available": true,
                        "codecs": ["h264", "hevc"],
                        "containers": ["mp4"],
                        "audioMux": true
                    }
                })),
                "export_begin" => {
                    if let Some(path_str) = payload
                        .get("config")
                        .and_then(|cfg| cfg.get("outputPath"))
                        .and_then(Value::as_str)
                    {
                        *output_for_codec.lock() = PathBuf::from(path_str);
                    }
                    Ok(Value::Null)
                }
                "export_feed_frame" => Ok(Value::Null),
                "export_finish" => {
                    let target = output_for_codec.lock().clone();
                    std::fs::write(&target, b"mp4-bytes").map_err(|error| error.to_string())?;
                    Ok(json!({ "byteLength": 9 }))
                }
                other => Err(format!("unexpected command {other}")),
            })),
            crate::rendering::state::RenderState::new(),
            None,
            Some(frame_bridge),
        ));
        let driver = Arc::new(NativeExportDriver::with_io(config, io));
        let job = rimecut_headless::InMemoryExportJob::with_async_driver(
            request,
            export_plan,
            snapshot,
            0,
            None,
            driver,
        );
        let result = job.result().await.expect("export job result");
        let _ = std::fs::remove_file(&output_path);
        assert_eq!(
            result.status,
            rimecut_headless::ExportResultStatus::Succeeded,
            "unexpected error: {:?}",
            result.error
        );
        let output = result.output.expect("export output");
        assert_eq!(output.provider_id, "org.rimecut.native-windows");
        assert_eq!(output.byte_length, 9);
    }

    #[tokio::test]
    async fn explicit_native_backend_fails_closed_without_public_web_fallback() {
        let mut request = request_at(MediaSourceKind::NativePath, None);
        request.encoder_config = Some(json!({
            "format": "mp4",
            "quality": "high",
            "resolutionHeight": 4320,
            "backend": "native"
        }));
        let mut snapshot = document_json("unused", false);
        snapshot["renderSettings"]["width"] = json!(7680);
        snapshot["renderSettings"]["height"] = json!(3840);
        let export_plan = plan(1);
        let config = Arc::new(
            resolve_native_export_config_with_options(
                &request,
                &export_plan,
                &snapshot,
                "org.rimecut.native-windows",
                None,
                None,
                false,
            )
            .expect("resolve explicit native export config"),
        );
        assert!(config.strict_native_backend);
        assert!(!config.uses_host_frame_preparation);
        assert_eq!((config.width, config.height), (7680, 3840));
        // Exceeding probed hardware maxDimensions must fail closed without
        // emitting `fallback: "public-web"`.
        let io = Arc::new(NativeExportIo::with_codec_and_bridges(
            config.clone(),
            HashMap::new(),
            NativeCodecClient::Test(Arc::new(|command, _| match command {
                "codec_capabilities" => Ok(json!({
                    "encode": {
                        "available": true,
                        "codecs": ["h264"],
                        "containers": ["mp4"],
                        "audioMux": true,
                        "maxDimensions": { "h264": { "width": 4096, "height": 2304 } }
                    }
                })),
                other => Err(format!("unexpected command {other}")),
            })),
            crate::rendering::state::RenderState::new(),
            None,
            None,
        ));
        let driver = NativeExportDriver::with_io(config.clone(), io);
        let error = driver
            .initialize(&snapshot)
            .await
            .expect_err("8K H.264 exceeding hardware maxDimensions must reject");
        assert!(
            !is_public_web_fallback(&error),
            "explicit backend=\"native\" must fail closed, not emit public-web fallback: {error:?}"
        );
        assert!(
            error.message.contains("4096x2304") && error.message.contains("7680x3840"),
            "diagnostic should explain hardware ceiling vs requested dimensions: {}",
            error.message
        );
    }

    #[test]
    fn pure_rust_effects_blur_background_and_vector_masks_avoid_host_frame_bridge_while_lut_and_pixelmask_route_to_bridge(
    ) {
        let request = request_at(MediaSourceKind::NativePath, None);
        let export_plan = plan(1);

        // Built-in non-LUT shader effects, vector geometric masks, standalone builtin
        // effect track clips, and blur background must stay on pure-Rust export.
        let mut pure_rust_snapshot = document_json("unused", false);
        pure_rust_snapshot["renderSettings"]["background"] =
            json!({ "type": "blur", "blurIntensity": 25 });
        pure_rust_snapshot["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{
            "id": "clip-builtin",
            "type": "video",
            "mediaId": "clip-1",
            "startTime": 0,
            "duration": 120_000,
            "trimStart": 0,
            "trimEnd": 0,
            "effects": [
                { "id": "fx-1", "type": "effect-brightness", "enabled": true, "params": { "bright": 0.2 } },
                { "id": "fx-2", "type": "blur", "enabled": true, "params": { "intensity": 12.0 } },
                { "id": "fx-disabled-lut", "type": "effect-lut", "enabled": false, "params": {} }
            ],
            "masks": [
                { "id": "m-rect", "type": "rectangle", "params": { "width": 0.8, "height": 0.8 } },
                { "id": "m-free", "type": "freeform", "params": { "closed": true, "points": [] } },
                { "id": "m-disabled-pixel", "type": "pixelmask", "params": { "enabled": false, "matteId": "matte-1" } }
            ]
        }]);
        pure_rust_snapshot["scenes"][0]["payload"]["tracks"]["overlay"] = json!([{
            "id": "fx-track",
            "type": "effect",
            "elements": [{
                "id": "fx-clip",
                "type": "effect",
                "effectType": "effect-vignette",
                "startTime": 0,
                "duration": 120_000,
                "trimStart": 0,
                "trimEnd": 0
            }]
        }]);
        let pure_config = resolve_native_export_config(
            &request,
            &export_plan,
            &pure_rust_snapshot,
            "org.rimecut.native-windows",
            None,
        )
        .expect("resolve pure-Rust builtin effect/mask config");
        assert!(
            !pure_config.uses_host_frame_preparation,
            "builtin shader effects, blur background, and vector masks must stay on pure Rust"
        );

        // Enabled `effect-lut` (including standalone `type: "effect"` track clips)
        // requires host LUT asset materialization -> must route to ExportFrameBridge.
        let mut lut_snapshot = pure_rust_snapshot.clone();
        lut_snapshot["scenes"][0]["payload"]["tracks"]["overlay"][0]["elements"][0]["effectType"] =
            json!("effect-lut");
        let lut_config = resolve_native_export_config(
            &request,
            &export_plan,
            &lut_snapshot,
            "org.rimecut.native-windows",
            None,
        )
        .expect("resolve LUT config");
        assert!(
            lut_config.uses_host_frame_preparation,
            "enabled effect-lut requires WebView LUT asset upload via ExportFrameBridge"
        );

        // Enabled `pixelmask` and `text` masks must route to ExportFrameBridge.
        for host_mask in [
            json!({ "id": "m-pix", "type": "pixelmask", "params": { "matteId": "m1" } }),
            json!({ "id": "m-txt", "type": "text", "params": { "content": "HI", "fontFamily": "Pacifico" } }),
        ] {
            let mut mask_snapshot = pure_rust_snapshot.clone();
            mask_snapshot["scenes"][0]["payload"]["tracks"]["main"]["elements"][0]["masks"] =
                json!([host_mask]);
            let mask_config = resolve_native_export_config(
                &request,
                &export_plan,
                &mask_snapshot,
                "org.rimecut.native-windows",
                None,
            )
            .expect("resolve host mask config");
            assert!(mask_config.uses_host_frame_preparation);
        }
    }

    #[test]
    fn document_scene_media_swaps_quarter_turn_display_dimensions_to_coded_space() {
        let mut snapshot = document_json("unused", false);
        snapshot["media"] = json!([
            {
                "mediaId": "portrait-display",
                "descriptorVersion": 1,
                "metadata": {
                    "type": "video",
                    "width": 1080,
                    "height": 1920,
                    "rotation": 90,
                    "dimensionSpace": "display"
                }
            },
            {
                "mediaId": "portrait-legacy-unmarked",
                "descriptorVersion": 1,
                "metadata": {
                    "type": "video",
                    "width": 1080,
                    "height": 1920,
                    "rotation": -90
                }
            },
            {
                "mediaId": "portrait-native-coded",
                "descriptorVersion": 1,
                "metadata": {
                    "type": "video",
                    "width": 1920,
                    "height": 1080,
                    "rotation": 270,
                    "dimensionSpace": "coded"
                }
            },
            {
                "mediaId": "upside-down-display",
                "descriptorVersion": 1,
                "metadata": {
                    "type": "video",
                    "width": 1920,
                    "height": 1080,
                    "rotation": 180,
                    "dimensionSpace": "display"
                }
            }
        ]);
        let doc: ProjectDocument = serde_json::from_value(snapshot).expect("parse document");
        let (media, _) = document_scene_media(&doc, 1920, 1080);

        assert_eq!(
            media.get("portrait-display"),
            Some(&SceneFrameMedia {
                width: 1920,
                height: 1080,
                rotation: 90.0
            })
        );
        assert_eq!(
            media.get("portrait-legacy-unmarked"),
            Some(&SceneFrameMedia {
                width: 1920,
                height: 1080,
                rotation: 270.0
            })
        );
        assert_eq!(
            media.get("portrait-native-coded"),
            Some(&SceneFrameMedia {
                width: 1920,
                height: 1080,
                rotation: 270.0
            })
        );
        assert_eq!(
            media.get("upside-down-display"),
            Some(&SceneFrameMedia {
                width: 1920,
                height: 1080,
                rotation: 180.0
            })
        );

        // Verify contain-fit quad parity on a 1920x1080 canvas: all three
        // portrait clips (90 / -90 / 270) must resolve to a 607.5x1080 vertical
        // display framing (`coded 1920x1080` rotated 90° inside 1920x1080),
        // never an unrotated wide landscape quad.
        for media_id in [
            "portrait-display",
            "portrait-legacy-unmarked",
            "portrait-native-coded",
        ] {
            let output = build_scene_frame(&SceneFrameRequest {
                payload: json!({
                    "tracks": {
                        "main": {
                            "id": "main",
                            "type": "video",
                            "elements": [{
                                "id": "v1",
                                "type": "video",
                                "name": "portrait",
                                "mediaId": media_id,
                                "startTime": 0,
                                "duration": 40_000,
                                "trimStart": 0,
                                "trimEnd": 0,
                                "params": {}
                            }]
                        },
                        "overlay": []
                    }
                }),
                time: 0,
                width: 1920,
                height: 1080,
                position_scale: 1.0,
                background: None,
                media: media.clone(),
                contributions: json!({}),
            })
            .expect("build portrait scene frame");
            let Some(FrameItemDescriptor::Layer(layer)) = output.frame.items.first() else {
                panic!("expected video layer for {media_id}");
            };
            // After 90°/270° rotation, coded width maps to vertical canvas height (1080),
            // and coded height maps to horizontal display width (1080 * 9 / 16 = 607.5).
            assert!(
                (layer.transform.width - 1080.0).abs() < 1.0
                    && (layer.transform.height - 607.5).abs() < 1.0,
                "unexpected transform for {media_id}: {:?}",
                layer.transform
            );
        }
    }

    #[tokio::test]
    async fn host_frame_bridge_prefetches_next_frame_strictly_after_feed_and_overlaps_audio_windows(
    ) {
        let mut request = request_at(MediaSourceKind::NativePath, None);
        request.encoder_config = Some(json!({
            "format": "mp4",
            "quality": "high",
            "resolutionHeight": 1080,
            "backend": "native",
            "includeAudio": true
        }));
        let mut snapshot = document_json("unused", false);
        snapshot["media"] = json!([{
            "mediaId": "pano-clip",
            "descriptorVersion": 1,
            "metadata": {
                "type": "video",
                "width": 3840,
                "height": 3840,
                "panoramic": { "projection": "fisheye", "needsStitching": true }
            }
        }]);
        snapshot["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{
            "id": "el-pano",
            "type": "video",
            "mediaId": "pano-clip",
            "startTime": 0,
            "duration": 120_000,
            "trimStart": 0,
            "trimEnd": 0,
            "params": { "panorama.mode": "erp" }
        }]);
        let interleaved_plan = build_export_plan(&ExportPlanRequest {
            payload_version: 1,
            duration_ticks: 8_000,
            fps: ExportFrameRate {
                numerator: 30,
                denominator: 1,
            },
            sample_rate: Some(48_000),
            audio_window_size_ms: Some(250),
            include_tail_frame: false,
        })
        .expect("interleaved plan");
        let steps = vec![
            ExportStep::AudioWindow {
                index: 0,
                start_us: 0,
                end_us: 33_333,
                pts_us: 0,
                start_sample: 0,
                sample_count: 1600,
                sample_rate: 48_000,
            },
            ExportStep::Frame {
                index: 0,
                ticks: 0,
                pts_us: 0,
                duration_us: 33_333,
            },
            ExportStep::AudioWindow {
                index: 1,
                start_us: 33_333,
                end_us: 66_667,
                pts_us: 33_333,
                start_sample: 1600,
                sample_count: 1600,
                sample_rate: 48_000,
            },
            ExportStep::Frame {
                index: 1,
                ticks: 4_000,
                pts_us: 33_333,
                duration_us: 33_333,
            },
        ];

        let config = Arc::new(
            resolve_native_export_config_with_options(
                &request,
                &interleaved_plan,
                &snapshot,
                "org.rimecut.native-windows",
                None,
                Some(2),
                false,
            )
            .expect("resolve interleaved panoramic export config"),
        );
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let frame_bridge = Arc::new(ExportFrameBridge::default());
        let bridge_cb = frame_bridge.clone();
        let events_frame = events.clone();
        frame_bridge
            .bind(
                config.request.session_id.clone(),
                config.request.job_id.clone(),
                Arc::new(move |req| {
                    let bridge = bridge_cb.clone();
                    let events = events_frame.clone();
                    Box::pin(async move {
                        events
                            .lock()
                            .push(format!("dispatch-frame:{}", req.frame_index));
                        bridge.complete(
                            &req.session_id,
                            &req.job_id,
                            &req.request_id,
                            Ok(serde_json::from_value(json!({
                                "frame": {
                                    "width": req.width,
                                    "height": req.height,
                                    "clear": { "color": [0.0, 0.0, 0.0, 1.0] },
                                    "items": [],
                                    "time": 0.0,
                                    "frameIndex": req.frame_index
                                },
                                "textures": []
                            }))
                            .expect("portable frame")),
                        )
                    })
                }),
            )
            .expect("bind frame bridge");
        let audio_bridge = Arc::new(ExportAudioBridge::default());
        let audio_cb = audio_bridge.clone();
        let events_audio = events.clone();
        audio_bridge
            .bind(
                config.request.session_id.clone(),
                config.request.job_id.clone(),
                2,
                Arc::new(move |req| {
                    let bridge = audio_cb.clone();
                    let events = events_audio.clone();
                    Box::pin(async move {
                        events
                            .lock()
                            .push(format!("audio-window:{}", req.start_sample));
                        let mut packet = Vec::new();
                        packet.extend_from_slice(b"RCA1");
                        packet.extend_from_slice(&1u32.to_le_bytes());
                        packet.extend_from_slice(&req.sample_rate.to_le_bytes());
                        packet.extend_from_slice(&2u32.to_le_bytes());
                        packet.extend_from_slice(&(req.sample_count as u32).to_le_bytes());
                        packet.resize(20 + (req.sample_count as usize) * 2 * 4, 0);
                        bridge.complete(&req.session_id, &req.job_id, &req.request_id, Ok(packet))
                    })
                }),
            )
            .expect("bind audio bridge");

        let events_codec = events.clone();
        let io = Arc::new(NativeExportIo::with_codec_and_bridges(
            config.clone(),
            HashMap::new(),
            NativeCodecClient::Test(Arc::new(move |command, payload| match command {
                "codec_capabilities" => Ok(json!({
                    "encode": {
                        "available": true,
                        "codecs": ["h264"],
                        "containers": ["mp4"],
                        "audioMux": true
                    }
                })),
                "export_begin" | "export_finish" => Ok(Value::Null),
                "export_feed_frame" => {
                    let idx = payload["frame"]["frameIndex"].as_i64().unwrap_or(-1);
                    events_codec.lock().push(format!("feed-frame:{idx}"));
                    Ok(Value::Null)
                }
                "export_feed_audio_binary_v1" => Ok(Value::Null),
                other => Err(format!("unexpected command {other}")),
            })),
            crate::rendering::state::RenderState::new(),
            Some(audio_bridge),
            Some(frame_bridge),
        ));
        let driver = NativeExportDriver::with_io(config, io);
        driver.initialize(&snapshot).await.expect("initialize");
        for step in steps {
            driver.drive(step, &snapshot).await.expect("drive step");
        }
        // Frame 0 is pre-dispatched right after initialize (before audio-window 0),
        // and Frame 1 is pre-dispatched strictly AFTER feed-frame:0 completes (before audio-window 1600),
        // never concurrently before feed-frame:0!
        assert_eq!(
            *events.lock(),
            vec![
                "dispatch-frame:0",
                "audio-window:0",
                "feed-frame:0",
                "dispatch-frame:1",
                "audio-window:1600",
                "feed-frame:1",
            ]
        );
    }

    #[test]
    fn builtin_transitions_stay_pure_rust_while_custom_transitions_route_to_host_bridge() {
        let mut fade_doc = document_json("unused", false);
        fade_doc["scenes"][0]["payload"]["tracks"]["main"]["transitions"] = json!([{
            "id": "tr-fade",
            "type": "transition-fade",
            "duration": 600,
            "params": {},
            "enabled": true,
            "elementAId": "a",
            "elementBId": "b"
        }]);
        let request = request_at(MediaSourceKind::NativePath, None);
        let fade_cfg = resolve_native_export_config(
            &request,
            &plan(2),
            &fade_doc,
            "org.rimecut.native-windows",
            None,
        )
        .expect("resolve fade transition config");
        assert!(
            !fade_cfg.uses_host_frame_preparation,
            "built-in transition-fade must remain on pure-Rust fast path"
        );

        let mut wipe_doc = document_json("unused", false);
        wipe_doc["scenes"][0]["payload"]["tracks"]["main"]["transitions"] = json!([{
            "id": "tr-dir-wipe",
            "type": "transition-directional-wipe",
            "duration": 600,
            "params": { "directionX": 1.0, "directionY": -1.0, "smoothness": 0.5 },
            "enabled": true,
            "elementAId": "a",
            "elementBId": "b"
        }]);
        let wipe_cfg = resolve_native_export_config(
            &request,
            &plan(2),
            &wipe_doc,
            "org.rimecut.native-windows",
            None,
        )
        .expect("resolve directional-wipe transition config");
        assert!(
            !wipe_cfg.uses_host_frame_preparation,
            "parameterized built-in transition-directional-wipe now evaluates in pure Rust"
        );

        let mut empty_param_wipe_doc = document_json("unused", false);
        empty_param_wipe_doc["scenes"][0]["payload"]["tracks"]["main"]["transitions"] = json!([{
            "id": "tr-dir-wipe-empty",
            "type": "transition-directional-wipe",
            "duration": 600,
            "params": {},
            "enabled": true,
            "elementAId": "a",
            "elementBId": "b"
        }]);
        let empty_param_wipe_cfg = resolve_native_export_config(
            &request,
            &plan(2),
            &empty_param_wipe_doc,
            "org.rimecut.native-windows",
            None,
        )
        .expect("resolve empty-params directional-wipe transition config");
        assert!(!empty_param_wipe_cfg.uses_host_frame_preparation);

        let mut custom_doc = document_json("unused", false);
        custom_doc["scenes"][0]["payload"]["tracks"]["main"]["transitions"] = json!([{
            "id": "tr-custom",
            "type": "plugin-custom-transition",
            "duration": 600,
            "params": {},
            "enabled": true,
            "elementAId": "a",
            "elementBId": "b"
        }]);
        let custom_cfg = resolve_native_export_config(
            &request,
            &plan(2),
            &custom_doc,
            "org.rimecut.native-windows",
            None,
        )
        .expect("resolve custom transition config");
        assert!(
            custom_cfg.uses_host_frame_preparation,
            "unknown/plugin transitions require ExportFrameBridge"
        );

        let mut disabled_custom_doc = custom_doc;
        disabled_custom_doc["scenes"][0]["payload"]["tracks"]["main"]["transitions"][0]
            ["enabled"] = json!(false);
        let disabled_cfg = resolve_native_export_config(
            &request,
            &plan(2),
            &disabled_custom_doc,
            "org.rimecut.native-windows",
            None,
        )
        .expect("resolve disabled custom transition config");
        assert!(
            !disabled_cfg.uses_host_frame_preparation,
            "disabled custom transition must not force ExportFrameBridge"
        );
    }

    #[test]
    fn explicit_unavailable_codec_provider_fails_closed_without_invoking_installed_plugin() {
        use std::sync::atomic::AtomicUsize;

        let installed_invocations = Arc::new(AtomicUsize::new(0));
        let counter_for_client = installed_invocations.clone();
        let _installed_client = NativeCodecClient::Test(Arc::new(move |_command, _payload| {
            counter_for_client.fetch_add(1, Ordering::SeqCst);
            Ok(Value::Null)
        }));

        let codec_providers = vec![
            (
                "org.rimecut.native-windows".to_owned(),
                "native-codec".to_owned(),
            ),
            (
                "com.acme.installed".to_owned(),
                "acme-installed-native".to_owned(),
            ),
        ];
        let load_errors = HashMap::new();
        let resolve_from_installed = |requested: Option<&str>| {
            crate::native_plugins::resolve_codec_target_from_catalog(
                &codec_providers,
                &load_errors,
                |plugin_id| matches!(plugin_id, "native-codec" | "acme-installed-native"),
                || Some("native-codec".to_owned()),
                "org.rimecut.native-windows",
                requested,
            )
        };

        let mut unavailable_req =
            request_at(MediaSourceKind::NativePath, Some("/tmp/out.mp4".to_owned()));
        unavailable_req.encoder_config = Some(json!({
            "backend": "com.acme.unavailable",
            "includeAudio": false,
        }));
        let snapshot = document_json("unused", false);
        let mut config = resolve_native_export_config(
            &unavailable_req,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            Some(&test_stage_root()),
        )
        .expect("explicit backend config parses before plugin resolution");
        assert_eq!(config.provider_id, "com.acme.unavailable");

        let err = resolve_export_codec_target(&mut config, true, resolve_from_installed)
            .expect_err("unavailable explicit provider must fail closed");
        assert_eq!(err.code, EngineErrorCode::ProviderUnavailable);
        assert_eq!(
            err.detail.get("selectedProvider").and_then(Value::as_str),
            Some("com.acme.unavailable")
        );
        assert_eq!(
            err.detail.get("fallback"),
            None,
            "strict explicit native provider failure must not silently fall back"
        );
        assert_eq!(
            installed_invocations.load(Ordering::SeqCst),
            0,
            "installed codec plugins must never be invoked when requested provider is unavailable"
        );

        let mut installed_req = unavailable_req;
        installed_req.encoder_config = Some(json!({
            "backend": "com.acme.installed",
            "includeAudio": false,
        }));
        let mut installed_cfg = resolve_native_export_config(
            &installed_req,
            &plan(2),
            &snapshot,
            "org.rimecut.native-windows",
            Some(&test_stage_root()),
        )
        .expect("installed provider config");
        let resolved_plugin =
            resolve_export_codec_target(&mut installed_cfg, true, resolve_from_installed)
                .expect("installed explicit provider resolves its declared plugin");
        assert_eq!(resolved_plugin, "acme-installed-native");
        assert_eq!(installed_cfg.provider_id, "com.acme.installed");
    }

    #[test]
    fn generic_native_export_on_web_selected_document_resolves_third_party_catalog_provider() {
        let codec_providers = vec![(
            "com.acme.vaapi-codec".to_owned(),
            "acme-vaapi-native".to_owned(),
        )];
        let load_errors = HashMap::new();

        let mut web_doc = document_json("unused", false);
        web_doc["providers"] = json!({
            "runtime.media.codec/v1": {
                "providerId": "org.rimecut.web-codec",
                "capabilityVersion": "v1"
            },
            "runtime.gpu.device/v1": {
                "providerId": "org.rimecut.web-gpu",
                "capabilityVersion": "v1"
            }
        });

        let mut generic_req =
            request_at(MediaSourceKind::NativePath, Some("/tmp/out.mp4".to_owned()));
        generic_req.encoder_config = Some(json!({
            "backend": "native",
            "includeAudio": false,
        }));

        // Verify both Windows (`org.rimecut.native-windows` absent from catalog)
        // and Linux (`native-codec` / `org.rimecut.web-codec` fallback) with
        // only a third-party native codec plugin installed.
        for host_fallback_provider in [
            "org.rimecut.native-windows",
            "org.rimecut.web-codec",
            "native-codec",
        ] {
            let mut cfg = resolve_native_export_config(
                &generic_req,
                &plan(2),
                &web_doc,
                host_fallback_provider,
                Some(&test_stage_root()),
            )
            .expect("generic native export config parses on Web-selected document");
            assert!(cfg.strict_native_backend);
            assert!(cfg.generic_native_request);
            assert_eq!(cfg.provider_id, "native");

            let resolved_plugin = resolve_export_codec_target(&mut cfg, true, |requested| {
                crate::native_plugins::resolve_codec_target_from_catalog(
                    &codec_providers,
                    &load_errors,
                    |plugin_id| plugin_id == "acme-vaapi-native",
                    || Some("acme-vaapi-native".to_owned()),
                    host_fallback_provider,
                    requested,
                )
            })
            .expect("generic native request must resolve installed third-party provider");
            assert_eq!(resolved_plugin, "acme-vaapi-native");
            assert_eq!(cfg.provider_id, "com.acme.vaapi-codec");
        }

        // An explicit unavailable provider on the same Web-selected document
        // must still fail closed without selecting `com.acme.vaapi-codec`.
        let mut explicit_missing_req = generic_req.clone();
        explicit_missing_req.encoder_config = Some(json!({
            "backend": "org.rimecut.native-windows",
            "includeAudio": false,
        }));
        let mut missing_cfg = resolve_native_export_config(
            &explicit_missing_req,
            &plan(2),
            &web_doc,
            "org.rimecut.native-windows",
            Some(&test_stage_root()),
        )
        .expect("explicit missing provider config");
        let missing_err = resolve_export_codec_target(&mut missing_cfg, true, |requested| {
            crate::native_plugins::resolve_codec_target_from_catalog(
                &codec_providers,
                &load_errors,
                |plugin_id| plugin_id == "acme-vaapi-native",
                || Some("acme-vaapi-native".to_owned()),
                "org.rimecut.native-windows",
                requested,
            )
        })
        .expect_err("absent explicit provider must fail closed");
        assert_eq!(missing_err.code, EngineErrorCode::ProviderUnavailable);
        assert_eq!(
            missing_err
                .detail
                .get("selectedProvider")
                .and_then(Value::as_str),
            Some("org.rimecut.native-windows")
        );
        assert_eq!(missing_err.detail.get("fallback"), None);
    }

    #[tokio::test]
    async fn export_materializer_quantizes_source_time_and_marks_monotonic_steps_sequential() {
        use rimecut_headless::{MediaSourceDescriptor, MediaSourceKind};

        let mut sources = HashMap::new();
        sources.insert(
            "sess-1:clip-a".to_owned(),
            MediaSourceDescriptor {
                media_id: "clip-a".into(),
                kind: MediaSourceKind::NativePath,
                locator: "/media/clip-a.mp4".into(),
                mime_type: Some("video/mp4".into()),
                telemetry: None,
            },
        );
        let decode_payloads: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = decode_payloads.clone();
        let codec = NativeCodecClient::Test(Arc::new(move |command, payload| match command {
            "media_open" => Ok(json!({
                "width": 1920,
                "height": 1080,
                "durationSecs": 10.0,
                "frameRate": 29.97002997002997,
                "videoTrackCount": 1
            })),
            "media_decode_frame" => {
                recorded.lock().push(payload.clone());
                Ok(json!({
                    "textureId": "video:export:job-1:occ-1@clip-a:frame",
                    "timestampSecs": payload["timeSecs"].as_f64().unwrap_or(0.0)
                }))
            }
            "media_close" => Ok(Value::Null),
            other => Err(format!("unexpected command {other}")),
        }));
        let mut media_is_video = HashMap::new();
        media_is_video.insert("clip-a".to_owned(), true);
        let materializer = NativeResourceMaterializer::with_codec(
            MediaSourceCatalog::Captured(sources.clone()),
            codec.clone(),
            RenderState::new(),
            "sess-1",
            media_is_video.clone(),
            "export:job-1",
            "export",
        );

        let make_texture = |ticks: f64| SceneFrameTexture {
            id: "source:el-1".into(),
            kind: "video".into(),
            occurrence_id: "main/el-1".into(),
            media_id: Some("clip-a".into()),
            source_time: Some(json!(ticks)),
            local_time: 0,
            width: 1920,
            height: 1080,
            params: Map::new(),
            recipe: None,
            scene: None,
        };

        // Frame 0 (negative preroll clamps to 0.0 via native_frame_policy; initial request is non-sequential)
        materializer
            .decode_texture(&make_texture(-600.0))
            .await
            .expect("initial decode");
        // Frame 1 (slow-motion same or slight forward advance -> sequential: true)
        materializer
            .decode_texture(&make_texture(2_000.0))
            .await
            .expect("slow-motion forward step");
        // Frame 2 (fast-forward step -> sequential: true)
        materializer
            .decode_texture(&make_texture(120_000.0))
            .await
            .expect("fast-forward step");
        // Frame 3 (reverse clip jump -> sequential omitted)
        materializer
            .decode_texture(&make_texture(24_000.0))
            .await
            .expect("reverse step");
        // Frame 4 (forward again from 0.2s -> sequential: true)
        materializer
            .decode_texture(&make_texture(24_000.0))
            .await
            .expect("same-timestamp hold step");

        let payloads = decode_payloads.lock().clone();
        assert_eq!(payloads.len(), 5);
        assert_eq!(payloads[0]["timeSecs"].as_f64(), Some(0.0));
        assert_eq!(payloads[0]["exact"], json!(true));
        assert_eq!(payloads[0].get("sequential"), None);

        assert_eq!(payloads[1]["exact"], json!(true));
        assert_eq!(payloads[1]["sequential"], json!(true));
        assert_eq!(
            payloads[1]["timeSecs"].as_f64(),
            time::native_frame_policy(2_000.0 / 120_000.0, time::FrameRate::FPS_29_97, None, None)
                .map(|p| p.quantized_time_seconds)
        );

        assert_eq!(payloads[2]["timeSecs"].as_f64(), Some(1.0));
        assert_eq!(payloads[2]["sequential"], json!(true));

        assert_eq!(payloads[3]["timeSecs"].as_f64(), Some(0.2));
        assert_eq!(payloads[3].get("sequential"), None);

        assert_eq!(payloads[4]["timeSecs"].as_f64(), Some(0.2));
        assert_eq!(payloads[4]["sequential"], json!(true));

        // Render-role materializers remain random-access (`sequential` omitted).
        decode_payloads.lock().clear();
        let render_materializer = NativeResourceMaterializer::with_codec(
            MediaSourceCatalog::Captured(sources),
            codec,
            RenderState::new(),
            "sess-1",
            media_is_video,
            "render:sess-1",
            "render",
        );
        render_materializer
            .decode_texture(&make_texture(0.0))
            .await
            .expect("render decode 0");
        render_materializer
            .decode_texture(&make_texture(4_000.0))
            .await
            .expect("render decode 1");
        let render_payloads = decode_payloads.lock().clone();
        assert_eq!(render_payloads.len(), 2);
        assert_eq!(render_payloads[0].get("sequential"), None);
        assert_eq!(render_payloads[1].get("sequential"), None);
    }

    #[tokio::test]
    async fn native_path_export_writes_sibling_mp4_temp_and_preserves_existing_file_on_cancel() {
        let dir = std::env::temp_dir().join(format!(
            "rimecut-native-atomic-export-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let target = dir.join("clip.mp4");
        std::fs::write(&target, b"existing-user-video").expect("seed existing");
        let target_str = target.to_string_lossy().into_owned();

        // 1. Cancelled native export writes to `.tmp.mp4` and leaves `clip.mp4` untouched.
        let config_cancel = Arc::new(
            resolve_at(MediaSourceKind::NativePath, false, Some(target_str.clone()))
                .expect("config"),
        );
        let begun_cancel_path = Arc::new(Mutex::new(None::<PathBuf>));
        let begun_cancel_ref = begun_cancel_path.clone();
        let io_cancel = NativeExportIo::with_codec(
            config_cancel.clone(),
            HashMap::new(),
            NativeCodecClient::Test(Arc::new(move |command, payload| match command {
                "codec_capabilities" => Ok(json!({
                    "encode": {
                        "available": true,
                        "codecs": ["h264"],
                        "containers": ["mp4"],
                        "audioMux": false
                    }
                })),
                "export_begin" => {
                    let out = PathBuf::from(
                        payload["config"]["outputPath"]
                            .as_str()
                            .expect("outputPath"),
                    );
                    std::fs::write(&out, b"partial-half-written-mp4").map_err(|e| e.to_string())?;
                    *begun_cancel_ref.lock() = Some(out);
                    Ok(Value::Null)
                }
                "export_cancel" => Ok(Value::Null),
                other => Err(format!("unexpected command {other}")),
            })),
            RenderState::new(),
        );
        io_cancel.begin(&config_cancel).await.expect("begin cancel");
        let temp_cancel = begun_cancel_path.lock().clone().expect("temp path");
        assert_ne!(temp_cancel, target);
        assert_eq!(
            temp_cancel.extension().and_then(|e| e.to_str()),
            Some("mp4")
        );
        assert_eq!(
            std::fs::read(&target).expect("existing while active"),
            b"existing-user-video"
        );
        io_cancel.cancel().await.expect("cancel");
        assert!(!temp_cancel.exists());
        assert_eq!(
            std::fs::read(&target).expect("existing after cancel"),
            b"existing-user-video"
        );

        // 2. Successful native export atomically replaces `clip.mp4` on finish.
        let config_ok = Arc::new(
            resolve_at(MediaSourceKind::NativePath, false, Some(target_str)).expect("config ok"),
        );
        let begun_ok_path = Arc::new(Mutex::new(None::<PathBuf>));
        let begun_ok_ref = begun_ok_path.clone();
        let io_ok = NativeExportIo::with_codec(
            config_ok.clone(),
            HashMap::new(),
            NativeCodecClient::Test(Arc::new(move |command, payload| match command {
                "codec_capabilities" => Ok(json!({
                    "encode": {
                        "available": true,
                        "codecs": ["h264"],
                        "containers": ["mp4"],
                        "audioMux": false
                    }
                })),
                "export_begin" => {
                    let out = PathBuf::from(
                        payload["config"]["outputPath"]
                            .as_str()
                            .expect("outputPath"),
                    );
                    *begun_ok_ref.lock() = Some(out);
                    Ok(Value::Null)
                }
                "export_finish" => {
                    let out = begun_ok_ref.lock().clone().expect("begun path");
                    std::fs::write(&out, b"complete-new-mp4").map_err(|e| e.to_string())?;
                    Ok(Value::Null)
                }
                other => Err(format!("unexpected command {other}")),
            })),
            RenderState::new(),
        );
        io_ok.begin(&config_ok).await.expect("begin ok");
        let reported = io_ok.finish().await.expect("finish ok");
        assert_eq!(reported, Some(16));
        assert!(!begun_ok_path.lock().as_ref().expect("temp").exists());
        assert_eq!(
            std::fs::read(&target).expect("replaced"),
            b"complete-new-mp4"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
